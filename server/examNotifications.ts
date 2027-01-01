import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { DB_PATH_RESOLVED, db, runInTransaction, writeAuditLog } from './db.ts';
import {
  computeIdentifierLookupHash,
  extractTwelveDigits,
  isMaskedAadhaarFormat,
  looksLikeAknuRegisterNo,
  maskAadhaar,
  redactAadhaarInString,
} from './aadhaarCrypto.ts';
import {
  detectCrossTypeSurplusSuggestions,
  fromPaise,
  resolveReceiptAllocationKind,
  solveStudentKindAllocations,
  toPaise,
  type AllocationFeeKind,
  type SolverComponentInput,
  type SolverReceiptInput,
} from './examAllocationsEngine.ts';
import { parseNotificationPdfBuffer } from './examNotificationParser.ts';
import { applyFeeCounterCors, publishExamLiveEvent } from './liveEvents.ts';
import {
  courseKeyOf,
  normalizeResultDateIso,
  notificationProgrammeKeyOf,
  normKey,
  normProgramme,
} from '../src/data/aknuCatalog.ts';
import { normalizeBatchLabel } from '../src/utils/examFeeNormalization.ts';
import {
  amountToIndianWords,
  buildExamAcknowledgementHeading,
  buildRevaluationAcknowledgementHeading,
  deriveAckAcademicYear,
  formatAckCourseOnly,
  formatAckDate,
  formatAckDateTime,
  getPaidRegularComponents,
  getPaidSupplementaryComponents,
  sortAckPapers,
  stripBbaFromText,
} from '../src/utils/acknowledgementFormat.ts';
import type {
  BatchAdvanceCandidate,
  BatchSemesterHistoryEntry,
  BatchSemesterProgressRecord,
  CandidateAllocatedReceiptItem,
  CandidatePaymentExplanationPayload,
  CandidateReceiptExplanationItem,
  CombinedExamCandidate,
  CrossTypeSurplusSuggestion,
  EligibilityApiResponse,
  ExamAcknowledgementRecord,
  ExamCandidateItem,
  ExamFeeCaptureMode,
  ExamFeeHead,
  ExamFeeScheduleRecord,
  ExamFeeType,
  ExamLateFeeTier,
  ExamNotificationCandidatesResponse,
  ExamNotificationPreviewResponse,
  ExamNotificationRecord,
  ExamNotificationStatus,
  ExamOtherFeeItem,
  ExamRegistrationStatus,
  FeeAllocationTargetOption,
  LastChanceRule,
  NotificationDdReport,
  NotificationDeletePreview,
  NotificationProgrammeKey,
  PaperCatalogRecord,
  PaperCatalogType,
  PaperResultRecord,
  PaymentCleanupAckConflict,
  PaymentCleanupAffectedStudent,
  PaymentCleanupReport,
  ReadyAckPreviewItem,
  ReadyAckPreviewResult,
  ReconcileAffectedReceiptItem,
  ReconcileAffectedStudentItem,
  ReconcileBatchSummary,
  ReconcileIssuedAckConflict,
  ReconcilePreviewResult,
  RevaluationAcknowledgementRecord,
  RevaluationAllocatedReceiptItem,
  RevaluationApplicationRecord,
  RevaluationApplicationStatus,
  RevaluationCandidateSearchEntry,
  RevaluationDashboardResponse,
  RevaluationExamEligibilityItem,
  RevaluationSelectedPaper,
  RevaluationSemesterSummaryItem,
  RevaluationSemesterWindowItem,
  StudentArrearAdjustmentRecord,
  StudentOptionalChoiceRecord,
  StudentRecord,
  StudentSemesterOverrideRecord,
  StudentSupplementarySelectionRecord,
  UniversityFeeSchedule,
  UniversityFineTier,
  UserPermissions,
} from '../src/types/academic.ts';
import {
  assembleCombinedCandidates,
  buildCandidateListsForNotification,
  buildNotificationPreview,
  classifyExamFeeReceipt,
  computeInitialBatchSemesterSeeds,
  computeNotificationPaymentWindow,
  computeSupplementaryFeeDue,
  DEFAULT_FEE_SCHEDULE_RATES,
  findMissingNotificationOptionalTargets,
  getRequiredOptionalTargetsForNotification,
  isComponentPaidStatus,
  isDateInPaymentWindow,
  parseNotificationReferenceDate,
  type ReadmissionChainInput,
  type StudentAttentionMeta,
} from '../src/utils/examLogic.ts';

export interface NotificationAuthUser {
  id: string;
  username: string;
  role: 'super_admin' | 'admin' | 'staff';
  permissions: UserPermissions;
}

export interface NotificationAuthRequest extends Request {
  authUser?: NotificationAuthUser;
}

export interface RegisterExamNotificationRoutesOptions {
  app: Express;
  requireAuth: RequestHandler;
  requirePermission: (perm: keyof UserPermissions) => RequestHandler;
  extractClientIp: (req: Request) => string | null;
  verifyExamFeeApiKey?: (
    req: Request,
  ) => { ok: true } | { ok: false; status: number; error: string };
}

const NOTIFICATIONS_DIR = path.resolve(path.dirname(DB_PATH_RESOLVED), 'notifications');
fs.mkdirSync(NOTIFICATIONS_DIR, { recursive: true });

const ALLOWED_NOTIFICATION_MIME_EXT: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
};

let candidatesCacheEpoch = 0;
let candidatesDeltaSeq = 0;
let candidatesStructuralResetSeq = 0;
const candidatesDeltaLog: Array<{ seq: number; notificationId: string; studentIds: string[] }> = [];
const MAX_DELTA_LOG_ENTRIES = 300;

interface CandidatesCacheEntry {
  version: string;
  structuralVersion: string;
  deltaSeq: number;
  dirtyStudentIds: Set<string>;
  payload: ExamNotificationCandidatesResponse;
}

const candidatesPayloadCache = new Map<string, CandidatesCacheEntry>();

export function invalidateNotificationCandidatesCache(notificationId?: string): void {
  candidatesCacheEpoch += 1;
  candidatesDeltaSeq += 1;
  candidatesStructuralResetSeq = candidatesDeltaSeq;
  if (notificationId) {
    candidatesPayloadCache.delete(`${notificationId}:0`);
    candidatesPayloadCache.delete(`${notificationId}:1`);
    for (let i = candidatesDeltaLog.length - 1; i >= 0; i--) {
      if (candidatesDeltaLog[i].notificationId === notificationId) {
        candidatesDeltaLog.splice(i, 1);
      }
    }
    return;
  }
  candidatesDeltaLog.length = 0;
  candidatesPayloadCache.clear();
}

export function recordNotificationPaymentDelta(
  notificationId: string,
  studentIds: string[],
): void {
  const cleanNotifId = String(notificationId || '').trim();
  const cleanStudentIds = Array.from(
    new Set(studentIds.map((id) => String(id || '').trim()).filter(Boolean)),
  );
  if (!cleanNotifId || cleanStudentIds.length === 0) return;

  candidatesDeltaSeq += 1;
  candidatesDeltaLog.push({
    seq: candidatesDeltaSeq,
    notificationId: cleanNotifId,
    studentIds: cleanStudentIds,
  });
  if (candidatesDeltaLog.length > MAX_DELTA_LOG_ENTRIES) {
    candidatesDeltaLog.splice(0, candidatesDeltaLog.length - MAX_DELTA_LOG_ENTRIES);
  }

  for (const suffix of ['0', '1']) {
    const entry = candidatesPayloadCache.get(`${cleanNotifId}:${suffix}`);
    if (entry) {
      for (const sid of cleanStudentIds) {
        entry.dirtyStudentIds.add(sid);
      }
    }
  }
}

export function recordNotificationPaymentDeltaAll(studentIds: string[]): void {
  const cleanStudentIds = Array.from(
    new Set(studentIds.map((id) => String(id || '').trim()).filter(Boolean)),
  );
  if (cleanStudentIds.length === 0) return;
  const openIds = new Set<string>();
  for (const entry of candidatesPayloadCache.values()) {
    openIds.add(entry.payload.notification.id);
  }
  try {
    const rows = db
      .prepare("SELECT id FROM exam_notifications WHERE status = 'open' AND deleted_at IS NULL")
      .all() as unknown as Array<{ id: string }>;
    for (const r of rows) openIds.add(String(r.id));
  } catch {
    // Non-fatal
  }
  for (const nid of openIds) {
    recordNotificationPaymentDelta(nid, cleanStudentIds);
  }
}

export function computeCandidatesStateParts(
  notificationId: string,
  includeHidden = false,
): { version: string; structuralVersion: string; paymentVersion: string } {
  const row = db
    .prepare(
      `SELECT
         (SELECT COALESCE(updated_at, '') || '|' || COALESCE(deleted_at, '') || '|' || status FROM exam_notifications WHERE id = ?) AS notif,
         (SELECT COALESCE(updated_at, '') FROM exam_fee_schedules WHERE notification_id = ?) AS fee_sched,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') || '|' || COALESCE(SUM(deleted), 0) FROM students) AS stu,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') FROM results) AS res,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(created_at), '') FROM readmission_history) AS readm,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') FROM paper_catalog) AS cat,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') FROM batch_semester_progress) AS bsp,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') FROM exam_registrations WHERE notification_id = ?) AS reg_cur,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') FROM exam_registrations WHERE notification_id != ?) AS reg_oth,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') || '|' || COALESCE(MAX(deleted_at), '') || '|' || COALESCE(SUM(COALESCE(semester_hint, 0)), 0) FROM exam_fees) AS fees,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') || '|' || COALESCE(SUM(COALESCE(needs_confirmation, 0)), 0) FROM exam_fee_allocations) AS allocs,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(issued_at), '') || '|' || COALESCE(MAX(voided_at), '') || '|' || COALESCE(MAX(hidden_at), '') FROM exam_acknowledgements WHERE notification_id = ?) AS acks,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') FROM student_optional_choices) AS opt,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') FROM student_semester_overrides) AS ovr,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(created_at), '') FROM student_arrear_adjustments WHERE notification_id = ? OR notification_id = '') AS adj,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') FROM student_supplementary_selections WHERE notification_id = ?) AS ssel,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(created_at), '') || '|' || COALESCE(MAX(undone_at), '') FROM legacy_cleanup_batches WHERE notification_id = ?) AS lcb,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(created_at), '') FROM payment_cleanup_reports) AS pcr,
         (SELECT COALESCE(value_json, '') FROM automation_settings WHERE key = 'prefs') AS prefs`,
    )
    .get(
      notificationId,
      notificationId,
      notificationId,
      notificationId,
      notificationId,
      notificationId,
      notificationId,
      notificationId,
    ) as unknown as Record<string, string | null> | undefined;

  const r = row || {};
  const structuralRaw = JSON.stringify({
    e: candidatesCacheEpoch,
    h: includeHidden ? 1 : 0,
    n: notificationId,
    notif: r.notif || '',
    fee_sched: r.fee_sched || '',
    stu: r.stu || '',
    res: r.res || '',
    readm: r.readm || '',
    cat: r.cat || '',
    bsp: r.bsp || '',
    reg_oth: r.reg_oth || '',
    opt: r.opt || '',
    ovr: r.ovr || '',
    adj: r.adj || '',
    ssel: r.ssel || '',
    lcb: r.lcb || '',
    pcr: r.pcr || '',
  });
  const paymentRaw = JSON.stringify({
    reg_cur: r.reg_cur || '',
    fees: r.fees || '',
    allocs: r.allocs || '',
    acks: r.acks || '',
    prefs: r.prefs || '',
  });
  const structuralVersion = crypto.createHash('sha256').update(structuralRaw).digest('hex').slice(0, 16);
  const paymentVersion = crypto.createHash('sha256').update(paymentRaw).digest('hex').slice(0, 16);
  const version = crypto
    .createHash('sha256')
    .update(`${structuralVersion}|${paymentVersion}`)
    .digest('hex')
    .slice(0, 16);
  return { version, structuralVersion, paymentVersion };
}

export function computeCandidatesStateVersion(
  notificationId: string,
  includeHidden = false,
): string {
  return computeCandidatesStateParts(notificationId, includeHidden).version;
}

function safeTruncate(value: unknown, maxLen = 250): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function isIsoDateOrEmpty(value: unknown): { ok: boolean; value: string } {
  const s = safeTruncate(value, 20);
  if (!s) return { ok: true, value: '' };
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { ok: true, value: s };
  return { ok: false, value: '' };
}

function sanitizeSemesterArray(
  input: unknown,
  maxSemester: number,
): number[] {
  if (!Array.isArray(input)) return [];
  const unique = new Set<number>();
  for (const item of input) {
    const n = Number(item);
    if (Number.isInteger(n) && n >= 1 && n <= maxSemester) {
      unique.add(n);
    }
  }
  return Array.from(unique).sort((a, b) => a - b);
}

function serializePaperCatalogRow(row: Record<string, unknown>): PaperCatalogRecord {
  return {
    id: String(row.id),
    programme:
      String(row.programme) === 'LL.B. (3-Year)' ? 'LL.B. (3-Year)' : 'B.A. LL.B. (5-Year)',
    courseKey: String(row.course_key) === 'LLB' ? 'LLB' : 'BALLB',
    semester: Number(row.semester) || 1,
    paperCode: String(row.paper_code || ''),
    paperOrder: Number(row.paper_order) || 1,
    paperName: String(row.paper_name || ''),
    officialLabel: String(row.official_label || row.paper_name || ''),
    paperType: String(row.paper_type || 'theory') as PaperCatalogType,
    optionalGroup: String(row.optional_group || ''),
    countsForFee: true,
    maxInternal: Number(row.max_internal) || 0,
    maxExternal: Number(row.max_external) || 0,
    credits: Number(row.credits) || 0,
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || ''),
  };
}

function serializeFeeScheduleRow(row: Record<string, unknown>): ExamFeeScheduleRecord {
  const numOrDefault = (val: unknown, fallback: number): number => {
    if (val === null || val === undefined || val === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Number(n.toFixed(2)) : fallback;
  };
  const numOrNull = (val: unknown): number | null => {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Number(n.toFixed(2)) : null;
  };
  return {
    id: String(row.id),
    notificationId: String(row.notification_id),
    regularFeePerSemester: numOrDefault(
      row.regular_fee_per_semester,
      DEFAULT_FEE_SCHEDULE_RATES.regularFeePerSemester,
    ),
    supplementaryTier1Fee: numOrDefault(
      row.supplementary_tier1_fee,
      DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier1Fee,
    ),
    supplementaryTier2Fee: numOrDefault(
      row.supplementary_tier2_fee,
      DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier2Fee,
    ),
    supplementaryTier3PlusFee: numOrDefault(
      row.supplementary_tier3_plus_fee,
      DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier3PlusFee,
    ),
    supplementarySeminarFlatFee: numOrDefault(
      row.supplementary_seminar_flat_fee,
      DEFAULT_FEE_SCHEDULE_RATES.supplementarySeminarFlatFee,
    ),
    improvementFee: numOrNull(row.improvement_fee),
    otherFees: safeJsonParse<ExamOtherFeeItem[]>(row.other_fees_json, []),
    lateFeeTiers: safeJsonParse<ExamLateFeeTier[]>(row.late_fee_tiers_json, []),
    updatedBy: String(row.updated_by || ''),
    updatedAt: String(row.updated_at || ''),
  };
}

function sanitizeUniversityFeeSchedule(input: unknown): UniversityFeeSchedule | null {
  if (!input || typeof input !== 'object') return null;
  const obj = input as Record<string, unknown>;
  const numOrNull = (val: unknown): number | null => {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Number(n.toFixed(2)) : null;
  };
  const regularFee = numOrNull(obj.regularFee);
  const backlogPerPaperFee = numOrNull(obj.backlogPerPaperFee);
  const backlogMaxFee = numOrNull(obj.backlogMaxFee);
  const registrationFee = numOrNull(obj.registrationFee);
  const fineTiers: UniversityFineTier[] = [];
  if (Array.isArray(obj.fineTiers)) {
    for (const row of obj.fineTiers.slice(0, 12)) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const amount = Number(r.amount);
      if (!Number.isFinite(amount) || amount < 0) continue;
      fineTiers.push({
        label: safeTruncate(r.label, 80) || `Fine ₹${amount}`,
        amount: Number(amount.toFixed(2)),
        dateHint: safeTruncate(r.dateHint, 100),
        deadlineRule: safeTruncate(r.deadlineRule, 140),
        chargeToStudent: r.chargeToStudent === true,
      });
    }
  }
  if (
    regularFee === null &&
    backlogPerPaperFee === null &&
    backlogMaxFee === null &&
    registrationFee === null &&
    fineTiers.length === 0
  ) {
    return null;
  }
  return {
    regularFee,
    backlogPerPaperFee,
    backlogMaxFee,
    registrationFee,
    fineTiers,
  };
}

function sanitizeLastChanceRules(input: unknown): LastChanceRule[] {
  if (!Array.isArray(input)) return [];
  const out: LastChanceRule[] = [];
  const seen = new Set<string>();
  for (const row of input.slice(0, 20)) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const year = Math.trunc(Number(r.year));
    const progRaw = String(r.programme || '').toUpperCase();
    const programme =
      progRaw === 'BALLB' ? 'BALLB' : progRaw === 'LLB' ? 'LLB' : null;
    if (!programme || !Number.isInteger(year) || year < 1990 || year > 2100) continue;
    const key = `${year}|${programme}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const cleanedNote = stripBbaFromText(safeTruncate(r.note, 220));
    out.push({
      year,
      programme,
      note: cleanedNote || `Last chance for ${year} admitted ${programme} batch`,
      snippet: stripBbaFromText(safeTruncate(r.snippet, 240)) || undefined,
    });
  }
  return out;
}

function sanitizeOptionalPapersMap(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(input as Record<string, unknown>)) {
    const key = safeTruncate(rawKey, 30).toUpperCase();
    const val = safeTruncate(rawVal, 40).toUpperCase();
    if (!key || !val) continue;
    if (/^(LLB|BALLB):\d{1,2}$/.test(key)) {
      out[key] = val;
    }
  }
  return out;
}

function serializeNotificationRow(
  row: Record<string, unknown>,
  feeSchedule: ExamFeeScheduleRecord | null,
): ExamNotificationRecord {
  const semsRaw = safeJsonParse<{ LLB?: number[]; BALLB?: number[]; BBALLB?: number[] }>(
    row.semesters_by_programme_json,
    {},
  );
  const extraRaw = safeJsonParse<{ LLB?: number[]; BALLB?: number[]; BBALLB?: number[] }>(
    row.extra_supplementary_json,
    {},
  );
  const optionalPapersByTarget = sanitizeOptionalPapersMap(
    safeJsonParse<Record<string, unknown>>(row.optional_papers_by_target_json, {}),
  );
  const filePath = String(row.file_path || '');
  const univFee = sanitizeUniversityFeeSchedule(
    safeJsonParse<Record<string, unknown>>(row.university_fee_schedule_json, {}),
  );
  const lastChanceRules = sanitizeLastChanceRules(
    safeJsonParse<unknown[]>(row.last_chance_rules_json, []),
  );
  const rawTitle = String(row.title || '');
  return {
    id: String(row.id),
    reference: String(row.reference_no || ''),
    title: stripBbaFromText(rawTitle) || rawTitle,
    sessionLabel: String(row.session_label || row.exam_session || ''),
    semestersByProgramme: {
      LLB: sanitizeSemesterArray(semsRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(semsRaw.BALLB, 10),
      BBALLB: [],
    },
    extraSupplementaryByProgramme: {
      LLB: sanitizeSemesterArray(extraRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(extraRaw.BALLB, 10),
      BBALLB: [],
    },
    optionalPapersByTarget,
    maxArrearYears: Math.max(0, Number(row.max_arrear_years) || 0),
    maxArrearAttempts: Math.max(0, Number(row.max_arrear_attempts) || 0),
    applyFrom: String(row.apply_from || ''),
    startDate: String(row.start_date || ''),
    lastDateNoFine: String(row.last_date_no_fine || ''),
    lastDateWithFine: String(row.last_date_with_fine || ''),
    examStartDate: String(row.exam_start_date || ''),
    paymentWindow: computeNotificationPaymentWindow({
      applyFrom: String(row.apply_from || ''),
      lastDateNoFine: String(row.last_date_no_fine || ''),
      lastDateWithFine: String(row.last_date_with_fine || ''),
      feeSchedule,
    }),
    status: String(row.status || 'draft') as ExamNotificationStatus,
    batchesAdvancedAt: String(row.batches_advanced_at || ''),
    sourceFileName: String(row.source_file_name || ''),
    sourceMimeType: String(row.source_mime_type || ''),
    sourceFileSize: Math.max(0, Number(row.source_file_size) || 0),
    sourceSha256: String(row.source_file_sha256 || ''),
    sourceDocumentId: String(row.source_document_id || ''),
    hasFileCopy: Boolean(filePath),
    feeSchedule,
    universityFeeSchedule: univFee,
    lastChanceRules,
    deletedAt: row.deleted_at ? String(row.deleted_at) : null,
    deletedBy: String(row.deleted_by || ''),
    deleteReason: String(row.delete_reason || ''),
    createdBy: String(row.created_by || ''),
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || ''),
  };
}

function serializeBatchProgressRow(
  row: Record<string, unknown>,
  studentCountMap?: Map<string, number>,
): BatchSemesterProgressRecord {
  const courseKey = String(row.course_key) === 'LLB' ? 'LLB' : 'BALLB';
  const maxSem = courseKey === 'BALLB' ? 10 : 6;
  const batch = String(row.batch || '');
  const curSem = Math.max(0, Math.min(maxSem, Number(row.current_semester) || 0));
  const addSems = sanitizeSemesterArray(
    safeJsonParse<number[]>(row.additional_semesters_json, []),
    maxSem,
  ).filter((s) => s !== curSem);

  return {
    id: String(row.id),
    programme: courseKey === 'LLB' ? 'LL.B. (3-Year)' : 'B.A. LL.B. (5-Year)',
    courseKey,
    batch,
    currentSemester: curSem,
    additionalSemesters: addSems,
    highestResultSemester: Math.max(0, Number(row.highest_result_semester) || 0),
    studentCount: studentCountMap ? studentCountMap.get(`${courseKey}|${batch}`) ?? 0 : 0,
    confirmed: Number(row.confirmed) === 1,
    updatedBy: String(row.updated_by || ''),
    updatedAt: String(row.updated_at || ''),
    history: safeJsonParse<BatchSemesterHistoryEntry[]>(row.history_json, []),
  };
}

function loadReadmissionHistoryRows(): ReadmissionChainInput[] {
  try {
    const rows = db
      .prepare(
        `SELECT student_id, reg_no, target_semester, continuing_batch, direction, created_at
         FROM readmission_history
         ORDER BY created_at DESC`,
      )
      .all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      studentId: String(r.student_id || ''),
      regNo: String(r.reg_no || ''),
      targetSemester: r.target_semester !== null && r.target_semester !== undefined ? Number(r.target_semester) : null,
      continuingBatch: String(r.continuing_batch || ''),
      direction: String(r.direction || ''),
      createdAt: String(r.created_at || ''),
    }));
  } catch {
    return [];
  }
}

interface PreloadedAcademicBase {
  students: StudentRecord[];
  results: PaperResultRecord[];
  readmissionHistory: ReadmissionChainInput[];
  catalog?: PaperCatalogRecord[];
  batchProgress?: BatchSemesterProgressRecord[];
}

function loadAllStudentsAndResults(): {
  students: StudentRecord[];
  results: PaperResultRecord[];
  readmissionHistory: ReadmissionChainInput[];
} {
  const stuRows = db
    .prepare('SELECT id, reg_no, admission_no, data_json FROM students WHERE deleted = 0 ORDER BY reg_no ASC')
    .all() as unknown as Array<{
    id: string;
    reg_no: string;
    admission_no: string;
    data_json: string;
  }>;
  const students = stuRows.map((r) => {
    const parsed = JSON.parse(r.data_json) as StudentRecord;
    return {
      ...parsed,
      regNo: parsed.regNo || String(r.reg_no || ''),
      admissionNo: parsed.admissionNo || String(r.admission_no || ''),
    };
  });

  const resRows = db
    .prepare('SELECT data_json FROM results')
    .all() as unknown as Array<{ data_json: string }>;
  const results = resRows.map((r) => JSON.parse(r.data_json) as PaperResultRecord);

  const readmissionHistory = loadReadmissionHistoryRows();
  return { students, results, readmissionHistory };
}

export function ensureBatchSemesterProgressSeeded(
  actorUsername = 'system',
  referenceDate: Date = new Date(),
  preloadedBase?: Pick<PreloadedAcademicBase, 'students' | 'results' | 'readmissionHistory'>,
): BatchSemesterProgressRecord[] {
  const { students, results, readmissionHistory } =
    preloadedBase ?? loadAllStudentsAndResults();
  const seeds = computeInitialBatchSemesterSeeds(
    students,
    results,
    readmissionHistory,
    referenceDate,
  );
  const studentCountMap = new Map<string, number>();
  for (const s of seeds) {
    studentCountMap.set(`${s.courseKey}|${s.batch}`, s.studentCount);
  }

  const existingRows = db
    .prepare('SELECT * FROM batch_semester_progress')
    .all() as unknown as Array<Record<string, unknown>>;
  const existingMap = new Map<string, Record<string, unknown>>();
  for (const r of existingRows) {
    existingMap.set(`${String(r.course_key)}|${String(r.batch)}`, r);
  }

  const nowIso = new Date().toISOString();
  const pendingInserts: Array<{
    id: string;
    programme: string;
    courseKey: 'LLB' | 'BALLB';
    batch: string;
    seededSemester: number;
    highestResultSemester: number;
    historyJson: string;
  }> = [];
  const pendingUpdates: Array<{
    id: string;
    nextSem: number;
    nextHigh: number;
    historyJson: string;
  }> = [];

  for (const s of seeds) {
    const existing = existingMap.get(`${s.courseKey}|${s.batch}`);
    if (!existing) {
      const id = `bsp_${s.courseKey.toLowerCase()}_${s.batch.replace(/[^a-zA-Z0-9]+/g, '_')}`;
      const history: BatchSemesterHistoryEntry[] = [
        {
          previousSemester: 0,
          nextSemester: s.seededSemester,
          action: 'seed',
          reason:
            s.highestResultSemester > 0
              ? `Auto-detected active Sem ${s.seededSemester} (highest stored regular result: Sem ${s.highestResultSemester})`
              : `Auto-detected active Sem ${s.seededSemester} (no stored results yet)`,
          updatedBy: actorUsername,
          updatedAt: nowIso,
        },
      ];
      pendingInserts.push({
        id,
        programme: s.programme,
        courseKey: s.courseKey,
        batch: s.batch,
        seededSemester: s.seededSemester,
        highestResultSemester: s.highestResultSemester,
        historyJson: JSON.stringify(history),
      });
    } else {
      const prevSem = Number(existing.current_semester) || 0;
      const prevHigh = Number(existing.highest_result_semester) || 0;
      const nextHigh = Math.max(prevHigh, s.highestResultSemester);
      const history = safeJsonParse<BatchSemesterHistoryEntry[]>(existing.history_json, []);
      const wasManuallyEdited = history.some(
        (h) => h.action === 'edit' || h.action === 'advance',
      );
      const calendarAdvanced =
        !wasManuallyEdited &&
        ((prevSem > 0 && s.seededSemester > prevSem) ||
          (prevSem > 0 && s.seededSemester === 0));
      const shouldAdvanceSem =
        s.highestResultSemester > prevHigh || Number(existing.confirmed) === 0 || calendarAdvanced;
      const isDowngradeOnConfirmed =
        Number(existing.confirmed) === 1 &&
        prevSem > 0 &&
        s.seededSemester > 0 &&
        s.seededSemester < prevSem;
      const nextSem = shouldAdvanceSem && !isDowngradeOnConfirmed ? s.seededSemester : prevSem;
      if (nextSem !== prevSem || nextHigh !== prevHigh) {
        if (nextSem !== prevSem) {
          history.unshift({
            previousSemester: prevSem,
            nextSemester: nextSem,
            action: 'seed',
            reason: calendarAdvanced
              ? `Auto-advanced to Sem ${nextSem === 0 ? 'Completed' : nextSem} for current academic session (prior results optional)`
              : `Re-detected after new results/readmission update (highest regular Sem ${s.highestResultSemester})`,
            updatedBy: actorUsername,
            updatedAt: nowIso,
          });
        }
        pendingUpdates.push({
          id: String(existing.id),
          nextSem,
          nextHigh,
          historyJson: JSON.stringify(history.slice(0, 40)),
        });
      }
    }
  }

  if (pendingInserts.length > 0 || pendingUpdates.length > 0) {
    runInTransaction(() => {
      const insStmt = db.prepare(`
        INSERT INTO batch_semester_progress (
          id, programme, course_key, batch, current_semester,
          additional_semesters_json, highest_result_semester, confirmed,
          history_json, updated_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, '[]', ?, 0, ?, ?, ?)
      `);
      const updStmt = db.prepare(`
        UPDATE batch_semester_progress SET
          current_semester = ?,
          highest_result_semester = ?,
          history_json = ?,
          updated_by = ?,
          updated_at = ?
        WHERE id = ?
      `);
      for (const ins of pendingInserts) {
        insStmt.run(
          ins.id,
          ins.programme,
          ins.courseKey,
          ins.batch,
          ins.seededSemester,
          ins.highestResultSemester,
          ins.historyJson,
          actorUsername,
          nowIso,
        );
      }
      for (const upd of pendingUpdates) {
        updStmt.run(
          upd.nextSem,
          upd.nextHigh,
          upd.historyJson,
          actorUsername,
          nowIso,
          upd.id,
        );
      }
    });
  }

  const rows = db
    .prepare(
      `SELECT * FROM batch_semester_progress
       ORDER BY batch DESC, course_key ASC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  return rows.map((r) => serializeBatchProgressRow(r, studentCountMap));
}

export function recomputeBatchSemesterProgress(
  actorUsername = 'system',
  referenceDate: Date = new Date(),
): BatchSemesterProgressRecord[] {
  return ensureBatchSemesterProgressSeeded(actorUsername, referenceDate);
}

function loadFeeScheduleMap(): Map<string, ExamFeeScheduleRecord> {
  const rows = db
    .prepare('SELECT * FROM exam_fee_schedules')
    .all() as unknown as Array<Record<string, unknown>>;
  const map = new Map<string, ExamFeeScheduleRecord>();
  for (const r of rows) {
    const rec = serializeFeeScheduleRow(r);
    map.set(rec.notificationId, rec);
  }
  return map;
}

export function getAllPaperCatalog(): PaperCatalogRecord[] {
  const rows = db
    .prepare(
      `SELECT * FROM paper_catalog
       ORDER BY course_key ASC, semester ASC, paper_order ASC, paper_code ASC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;
  return rows.map(serializePaperCatalogRow);
}

export function getAllExamNotifications(
  filter: 'active' | 'deleted' | 'all' = 'active',
): ExamNotificationRecord[] {
  const scheduleMap = loadFeeScheduleMap();
  const whereClause =
    filter === 'deleted'
      ? 'WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, created_at DESC'
      : filter === 'all'
        ? 'ORDER BY created_at DESC'
        : 'WHERE deleted_at IS NULL ORDER BY created_at DESC';
  const rows = db
    .prepare(`SELECT * FROM exam_notifications ${whereClause}`)
    .all() as unknown as Array<Record<string, unknown>>;
  return rows.map((r) => serializeNotificationRow(r, scheduleMap.get(String(r.id)) ?? null));
}

export function getExamNotificationById(
  id: string,
  includeDeleted = false,
): ExamNotificationRecord | null {
  const row = db
    .prepare(
      includeDeleted
        ? 'SELECT * FROM exam_notifications WHERE id = ?'
        : 'SELECT * FROM exam_notifications WHERE id = ? AND deleted_at IS NULL',
    )
    .get(id) as unknown as Record<string, unknown> | undefined;
  if (!row) return null;
  const schedRow = db
    .prepare('SELECT * FROM exam_fee_schedules WHERE notification_id = ?')
    .get(id) as unknown as Record<string, unknown> | undefined;
  return serializeNotificationRow(row, schedRow ? serializeFeeScheduleRow(schedRow) : null);
}

export function computeNotificationDeletePreview(
  notificationId: string,
): NotificationDeletePreview | null {
  const row = db
    .prepare('SELECT id, title, deleted_at, file_path FROM exam_notifications WHERE id = ?')
    .get(notificationId) as unknown as
    | { id: string; title: string; deleted_at: string | null; file_path: string }
    | undefined;
  if (!row || row.deleted_at) return null;

  const regStats = db
    .prepare(
      `SELECT COUNT(*) AS regCount
       FROM exam_registrations
       WHERE notification_id = ?`,
    )
    .get(notificationId) as unknown as { regCount: number };

  const combAckStats = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM exam_acknowledgements
       WHERE notification_id = ? AND status = 'Issued'`,
    )
    .get(notificationId) as unknown as { cnt: number };

  const allocStats = db
    .prepare(
      `SELECT COUNT(*) AS allocCount
       FROM exam_fee_allocations efa
       INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
       WHERE efa.notification_id = ? AND efa.status = 'active' AND ef.deleted_at IS NULL`,
    )
    .get(notificationId) as unknown as { allocCount: number };

  const ttStats = db
    .prepare('SELECT COUNT(*) AS ttCount FROM exam_schedules WHERE notification_id = ?')
    .get(notificationId) as unknown as { ttCount: number };

  const docStats = db
    .prepare(
      "SELECT COUNT(*) AS docCount FROM source_documents WHERE doc_type = 'exam_notification' AND linked_entity_id = ? AND deleted_at IS NULL",
    )
    .get(notificationId) as unknown as { docCount: number };

  const registrationsCount = Number(regStats?.regCount) || 0;
  const matchedPaymentsCount = Number(allocStats?.allocCount) || 0;
  const issuedAcknowledgementsCount = Number(combAckStats?.cnt) || 0;
  const timetablesCount = Number(ttStats?.ttCount) || 0;
  const sourceDocumentsCount =
    (Number(docStats?.docCount) || 0) +
    (row.file_path && (Number(docStats?.docCount) || 0) === 0 ? 1 : 0);
  const needsStrongConfirm = matchedPaymentsCount > 0 || issuedAcknowledgementsCount > 0;

  return {
    notificationId: String(row.id),
    title: String(row.title || ''),
    registrationsCount,
    matchedPaymentsCount,
    issuedAcknowledgementsCount,
    timetablesCount,
    sourceDocumentsCount,
    requiresTypedConfirmation: needsStrongConfirm,
    requiresReason: needsStrongConfirm,
  };
}

export function softDeleteExamNotification(params: {
  id: string;
  actor: { id: string; username: string; role: string };
  confirmText?: string;
  reason?: string;
  ipAddress?: string | null;
}): {
  deletedNotification: ExamNotificationRecord;
  preview: NotificationDeletePreview;
  voidedAcknowledgements: number;
  unlinkedPayments: number;
} {
  const { id, actor, confirmText = '', reason = '', ipAddress = null } = params;
  const before = getExamNotificationById(id, false);
  if (!before) {
    throw new Error('Exam notification not found or already deleted.');
  }

  const preview = computeNotificationDeletePreview(id)!;
  const cleanReason = safeTruncate(reason, 300);
  if (preview.requiresTypedConfirmation) {
    const cleanConfirm = safeTruncate(confirmText, 220);
    const titleMatches =
      cleanConfirm.toLowerCase() === before.title.trim().toLowerCase() ||
      cleanConfirm.toUpperCase() === 'DELETE';
    if (!titleMatches) {
      throw new Error(
        `Typed confirmation required: enter "${before.title}" or DELETE because this notification has linked payments or acknowledgements.`,
      );
    }
    if (!cleanReason) {
      throw new Error(
        'A deletion reason is required because this notification has linked payments or acknowledgements.',
      );
    }
  }

  const nowIso = new Date().toISOString();
  const auditReason = cleanReason || 'Deleted by administrator';
  let voidedAcknowledgements = 0;
  let unlinkedPayments = 0;

  runInTransaction(() => {
    db.prepare(
      `UPDATE exam_notifications
       SET deleted_at = ?, deleted_by = ?, delete_reason = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nowIso, actor.username, auditReason, nowIso, id);

    db.prepare(
      `UPDATE source_documents
       SET deleted_at = ?
       WHERE doc_type = 'exam_notification' AND linked_entity_id = ? AND deleted_at IS NULL`,
    ).run(nowIso, id);

    const voidAckRes = db
      .prepare(
        `UPDATE exam_acknowledgements
         SET status = 'Voided',
             voided_at = ?,
             voided_by = ?,
             void_reason = ?
         WHERE notification_id = ? AND status = 'Issued'`,
      )
      .run(nowIso, actor.username, auditReason, id);

    const voidRes = db
      .prepare(
        `UPDATE exam_registrations
         SET voided_at = ?,
             voided_by = ?,
             void_reason = ?,
             status = CASE WHEN status = 'Acknowledged' THEN 'Eligible' ELSE status END,
             updated_at = ?
         WHERE notification_id = ?
           AND voided_at = ''
           AND (status = 'Acknowledged' OR acknowledgement_no != '')`,
      )
      .run(nowIso, actor.username, auditReason, nowIso, id);
    voidedAcknowledgements = Math.max(
      Number(voidAckRes.changes) || 0,
      Number(voidRes.changes) || 0,
    );

    const unlinkAllocRes = db
      .prepare(
        `UPDATE exam_fee_allocations
         SET status = 'unlinked',
             unlink_reason = ?,
             unlinked_by = ?,
             unlinked_at = ?,
             updated_at = ?
         WHERE notification_id = ? AND status = 'active'`,
      )
      .run(auditReason, actor.username, nowIso, nowIso, id);
    unlinkedPayments = Number(unlinkAllocRes.changes) || 0;

    db.prepare(
      `UPDATE exam_registrations
       SET fee_paid = 0,
           status = CASE WHEN status IN ('Paid', 'Partially Paid', 'Acknowledged') THEN 'Eligible' ELSE status END,
           updated_at = ?
       WHERE notification_id = ?`,
    ).run(nowIso, id);
  });

  refreshExamFeeClassifications();

  const deletedNotification = getExamNotificationById(id, true)!;
  writeAuditLog({
    actorId: actor.id,
    actorUsername: actor.username,
    actorRole: actor.role,
    action: 'EXAM_NOTIFICATION_SOFT_DELETED',
    target: id,
    details: `Soft-deleted "${before.title}" (voided ${voidedAcknowledgements} ack, unlinked ${unlinkedPayments} payment allocation(s))`,
    before,
    after: deletedNotification,
    reason: auditReason,
    ipAddress,
  });

  return {
    deletedNotification,
    preview,
    voidedAcknowledgements,
    unlinkedPayments,
  };
}

export function restoreExamNotification(params: {
  id: string;
  actor: { id: string; username: string; role: string };
  reason?: string;
  ipAddress?: string | null;
  nowMs?: number;
}): ExamNotificationRecord {
  const { id, actor, reason = '', ipAddress = null, nowMs = Date.now() } = params;
  const before = getExamNotificationById(id, true);
  if (!before || !before.deletedAt) {
    throw new Error('Deleted exam notification not found.');
  }

  const deletedMs = Date.parse(before.deletedAt);
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
  if (!Number.isFinite(deletedMs) || nowMs - deletedMs > thirtyDaysMs) {
    throw new Error('Restore window expired: notifications can only be restored within 30 days of deletion.');
  }

  const nowIso = new Date(nowMs).toISOString();
  const restoreReason = safeTruncate(reason, 250) || 'Restored from soft-delete within 30 days';

  runInTransaction(() => {
    db.prepare(
      `UPDATE exam_notifications
       SET deleted_at = NULL, deleted_by = '', delete_reason = '', updated_at = ?
       WHERE id = ?`,
    ).run(nowIso, id);

    db.prepare(
      `UPDATE source_documents
       SET deleted_at = NULL
       WHERE doc_type = 'exam_notification' AND linked_entity_id = ?`,
    ).run(id);
  });

  const restored = getExamNotificationById(id, false)!;
  writeAuditLog({
    actorId: actor.id,
    actorUsername: actor.username,
    actorRole: actor.role,
    action: 'EXAM_NOTIFICATION_RESTORED',
    target: id,
    details: `Restored soft-deleted notification "${restored.title}"`,
    before,
    after: restored,
    reason: restoreReason,
    ipAddress,
  });

  return restored;
}

function resolveSafeNotificationFilePath(storedRelPath: string): string | null {
  const baseName = path.basename(String(storedRelPath || '').trim());
  if (!baseName) return null;
  const resolved = path.resolve(NOTIFICATIONS_DIR, baseName);
  if (!resolved.startsWith(NOTIFICATIONS_DIR + path.sep)) return null;
  return resolved;
}

function saveNotificationAttachment(sourceFile: {
  fileName?: unknown;
  mimeType?: unknown;
  dataBase64?: unknown;
}): {
  filePath: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  sha256: string;
} {
  const rawBase64 = String(sourceFile.dataBase64 || '')
    .replace(/^data:[^;]+;base64,/, '')
    .trim();
  if (!rawBase64) {
    throw new Error('Attached file is empty.');
  }
  const mimeType = safeTruncate(sourceFile.mimeType || 'application/pdf', 100).toLowerCase();
  const origName =
    safeTruncate(sourceFile.fileName || 'notification.pdf', 180).replace(/[^\w.\- ()]/g, '_') ||
    'notification.pdf';

  let ext = ALLOWED_NOTIFICATION_MIME_EXT[mimeType] || '';
  if (!ext) {
    const m = /\.(pdf|png|jpe?g|webp)$/i.exec(origName);
    if (m) {
      ext = `.${m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase()}`;
    }
  }
  if (!ext) {
    throw new Error('Unsupported attachment format. Only PDF, PNG, JPG, and WEBP are allowed.');
  }

  const normalizedMime =
    ext === '.pdf'
      ? 'application/pdf'
      : ext === '.png'
        ? 'image/png'
        : ext === '.webp'
          ? 'image/webp'
          : 'image/jpeg';

  const buf = Buffer.from(rawBase64, 'base64');
  if (buf.length === 0 || buf.length > 12 * 1024 * 1024) {
    throw new Error('Attached notification file must be non-empty and under 12 MB.');
  }

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const safeStoredName = `notif-${crypto.randomUUID()}${ext}`;
  const fullPath = resolveSafeNotificationFilePath(safeStoredName);
  if (!fullPath) {
    throw new Error('Invalid notification attachment path.');
  }
  fs.writeFileSync(fullPath, buf);
  return {
    filePath: safeStoredName,
    fileName: origName,
    mimeType: normalizedMime,
    fileSize: buf.length,
    sha256,
  };
}

function removeNotificationFileIfPresent(storedRelPath: string): void {
  const full = resolveSafeNotificationFilePath(storedRelPath);
  if (full && fs.existsSync(full)) {
    try {
      fs.unlinkSync(full);
    } catch {
      // ignore cleanup failures
    }
  }
}

function validateFeeRequired(value: unknown, fallback: number, fieldName: string): number {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100000) {
    throw new Error(`${fieldName} must be a valid non-negative amount.`);
  }
  return Number(n.toFixed(2));
}

function validateFeeOptional(value: unknown, fieldName: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100000) {
    throw new Error(`${fieldName} must be a valid non-negative amount.`);
  }
  return Number(n.toFixed(2));
}

function parseFeeScheduleBody(body: Record<string, unknown>): {
  regularFeePerSemester: number;
  supplementaryTier1Fee: number;
  supplementaryTier2Fee: number;
  supplementaryTier3PlusFee: number;
  supplementarySeminarFlatFee: number;
  improvementFee: number | null;
  lateFeeTiers: ExamLateFeeTier[];
  otherFees: ExamOtherFeeItem[];
} {
  const regularFeePerSemester = validateFeeRequired(
    body.regularFeePerSemester,
    DEFAULT_FEE_SCHEDULE_RATES.regularFeePerSemester,
    'Regular Fee per Semester',
  );
  const supplementaryTier1Fee = validateFeeRequired(
    body.supplementaryTier1Fee,
    DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier1Fee,
    'Supplementary 1-Paper Fee',
  );
  const supplementaryTier2Fee = validateFeeRequired(
    body.supplementaryTier2Fee,
    DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier2Fee,
    'Supplementary 2-Paper Fee',
  );
  const supplementaryTier3PlusFee = validateFeeRequired(
    body.supplementaryTier3PlusFee,
    DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier3PlusFee,
    'Supplementary 3+ Papers Fee',
  );
  const supplementarySeminarFlatFee = validateFeeRequired(
    body.supplementarySeminarFlatFee,
    DEFAULT_FEE_SCHEDULE_RATES.supplementarySeminarFlatFee,
    'Supplementary Seminar/Clinical Flat Fee',
  );
  const improvementFee = validateFeeOptional(body.improvementFee, 'Improvement Fee');

  const lateFeeTiers: ExamLateFeeTier[] = [];
  if (Array.isArray(body.lateFeeTiers)) {
    for (const item of body.lateFeeTiers.slice(0, 12)) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const fromDate = isIsoDateOrEmpty(row.fromDate);
      const toDate = isIsoDateOrEmpty(row.toDate);
      const amount = Number(row.amount);
      if (!fromDate.ok || !toDate.ok || !Number.isFinite(amount) || amount < 0) {
        throw new Error('Each late fee tier requires valid dates and a non-negative amount.');
      }
      lateFeeTiers.push({
        label: safeTruncate(row.label, 80) || 'Late Fee',
        fromDate: fromDate.value,
        toDate: toDate.value,
        amount: Number(amount.toFixed(2)),
      });
    }
  }

  const otherFees: ExamOtherFeeItem[] = [];
  if (Array.isArray(body.otherFees)) {
    for (const item of body.otherFees.slice(0, 12)) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const amount = Number(row.amount);
      if (!Number.isFinite(amount) || amount < 0) {
        throw new Error('Other fee amounts must be non-negative.');
      }
      const applies =
        row.appliesTo === 'Regular' || row.appliesTo === 'Supplementary'
          ? row.appliesTo
          : 'Both';
      const label = safeTruncate(row.label, 80);
      if (!label) continue;
      otherFees.push({ label, amount: Number(amount.toFixed(2)), appliesTo: applies });
    }
  }

  return {
    regularFeePerSemester,
    supplementaryTier1Fee,
    supplementaryTier2Fee,
    supplementaryTier3PlusFee,
    supplementarySeminarFlatFee,
    improvementFee,
    lateFeeTiers,
    otherFees,
  };
}

export function serializeAcknowledgementRow(row: Record<string, unknown>): ExamAcknowledgementRecord {
  return {
    id: String(row.id),
    notificationId: String(row.notification_id),
    studentId: String(row.student_id),
    rollNo: redactAadhaarInString(String(row.roll_no || '')),
    acknowledgementNo: String(row.acknowledgement_no || ''),
    verificationToken: String(row.verification_token || ''),
    isPartial: Number(row.is_partial) === 1,
    partialReason: String(row.partial_reason || ''),
    regularSummary: safeJsonParse(row.regular_summary_json, []),
    supplementarySummary: safeJsonParse(row.supplementary_summary_json, []),
    optionalSummary: safeJsonParse(row.optional_summary_json, []),
    transactionIds: safeJsonParse<string[]>(row.transaction_ids_json, []),
    receiptNos: safeJsonParse<string[]>(row.receipt_nos_json, []),
    totalFeeDue: Number(row.total_fee_due) || 0,
    totalFeePaid: Number(row.total_fee_paid) || 0,
    status: String(row.status) === 'Voided' ? 'Voided' : 'Issued',
    issuedBy: String(row.issued_by || ''),
    issuedAt: String(row.issued_at || ''),
    voidedBy: String(row.voided_by || ''),
    voidedAt: String(row.voided_at || ''),
    voidReason: String(row.void_reason || ''),
    hiddenAt: row.hidden_at ? String(row.hidden_at) : null,
    hiddenBy: String(row.hidden_by || ''),
    hideReason: String(row.hide_reason || ''),
    replacesAckId: String(row.replaces_ack_id || ''),
    replacesAckNo: String(row.replaces_ack_no || ''),
  };
}

function isAckRollPending(rollNo: unknown): boolean {
  const trimmed = String(rollNo || '').trim();
  return !trimmed || /^Register No/i.test(trimmed) || isMaskedAadhaarFormat(trimmed);
}

function loadAcknowledgementsForNotification(notificationId: string): {
  all: ExamAcknowledgementRecord[];
  visible: ExamAcknowledgementRecord[];
  activeByStudent: Map<string, ExamAcknowledgementRecord>;
  latestVoidedByStudent: Map<string, ExamAcknowledgementRecord>;
} {
  const rows = db
    .prepare('SELECT * FROM exam_acknowledgements WHERE notification_id = ? ORDER BY issued_at DESC, rowid DESC')
    .all(notificationId) as unknown as Array<Record<string, unknown>>;
  const all = rows.map(serializeAcknowledgementRow);

  const studentIds = Array.from(new Set(all.map((a) => a.studentId).filter(Boolean)));
  const currentRegByStudent = new Map<string, string>();
  if (studentIds.length > 0) {
    const placeholders = studentIds.map(() => '?').join(', ');
    const stuRows = db
      .prepare(`SELECT id, reg_no FROM students WHERE deleted = 0 AND id IN (${placeholders})`)
      .all(...studentIds) as unknown as Array<{ id: string; reg_no: string }>;
    for (const s of stuRows) {
      const clean = String(s.reg_no || '').trim();
      if (clean) currentRegByStudent.set(String(s.id), clean);
    }
  }

  for (const ack of all) {
    const mappedRegNo = currentRegByStudent.get(ack.studentId) || '';
    if (ack.status === 'Issued' && mappedRegNo && isAckRollPending(ack.rollNo)) {
      ack.needsRegNoReissue = true;
      ack.currentStudentRegNo = mappedRegNo;
    }
  }

  const visible = all.filter((a) => !a.hiddenAt);
  const activeByStudent = new Map<string, ExamAcknowledgementRecord>();
  const latestVoidedByStudent = new Map<string, ExamAcknowledgementRecord>();
  for (const ack of all) {
    if (ack.status === 'Issued' && !activeByStudent.has(ack.studentId)) {
      activeByStudent.set(ack.studentId, ack);
    }
    if (ack.status === 'Voided' && !ack.hiddenAt && !latestVoidedByStudent.has(ack.studentId)) {
      latestVoidedByStudent.set(ack.studentId, ack);
    }
  }
  return { all, visible, activeByStudent, latestVoidedByStudent };
}

function cleanRollMatch(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase();
}

function loadScopedAcademicBase(
  studentIds: string[],
  actorUsername = 'system',
): PreloadedAcademicBase {
  const cleanIds = Array.from(
    new Set(studentIds.map((id) => String(id || '').trim()).filter(Boolean)),
  );
  const catalog = getAllPaperCatalog();
  if (cleanIds.length === 0) {
    return {
      students: [],
      results: [],
      readmissionHistory: [],
      catalog,
      batchProgress: [],
    };
  }
  const stuPh = cleanIds.map(() => '?').join(', ');
  const stuRows = db
    .prepare(
      `SELECT id, reg_no, admission_no, data_json
       FROM students
       WHERE deleted = 0 AND id IN (${stuPh})`,
    )
    .all(...cleanIds) as unknown as Array<{
    id: string;
    reg_no: string | null;
    admission_no: string;
    data_json: string;
  }>;
  const students: StudentRecord[] = stuRows.map((r) => {
    const parsed = JSON.parse(r.data_json) as StudentRecord;
    return {
      ...parsed,
      regNo: parsed.regNo || String(r.reg_no || ''),
      admissionNo: parsed.admissionNo || String(r.admission_no || ''),
    };
  });

  const regList = Array.from(
    new Set(students.map((s) => String(s.regNo || '').trim()).filter(Boolean)),
  );
  const resSqlParts = [`student_id IN (${stuPh})`];
  const resArgs: string[] = [...cleanIds];
  if (regList.length > 0) {
    resSqlParts.push(`reg_no IN (${regList.map(() => '?').join(', ')})`);
    resArgs.push(...regList);
  }
  const resRows = db
    .prepare(`SELECT data_json FROM results WHERE ${resSqlParts.join(' OR ')}`)
    .all(...resArgs) as unknown as Array<{ data_json: string }>;
  const results: PaperResultRecord[] = resRows.map(
    (r) => JSON.parse(r.data_json) as PaperResultRecord,
  );

  const readmRows = db
    .prepare(
      `SELECT student_id, reg_no, target_semester, continuing_batch, direction, created_at
       FROM readmission_history
       WHERE student_id IN (${stuPh})
       ORDER BY created_at DESC`,
    )
    .all(...cleanIds) as unknown as Array<Record<string, unknown>>;
  const readmissionHistory: ReadmissionChainInput[] = readmRows.map((r) => ({
    studentId: String(r.student_id || ''),
    regNo: String(r.reg_no || ''),
    targetSemester:
      r.target_semester !== null && r.target_semester !== undefined
        ? Number(r.target_semester)
        : null,
    continuingBatch: String(r.continuing_batch || ''),
    direction: String(r.direction || ''),
    createdAt: String(r.created_at || ''),
  }));

  const bpRows = db
    .prepare('SELECT * FROM batch_semester_progress')
    .all() as unknown as Array<Record<string, unknown>>;
  const existingCohortKeys = new Set(
    bpRows.map((r) => `${String(r.course_key)}|${String(r.batch)}`),
  );
  const needsSeed =
    bpRows.length === 0 ||
    students.some((s) => {
      const ck = courseKeyOf(s.course, s.regNo);
      const prog = normProgramme(s.course, s.regNo);
      const nb = normalizeBatchLabel(s.batch, prog, s.regNo);
      return Boolean(nb && !existingCohortKeys.has(`${ck}|${nb}`));
    });
  const batchProgress: BatchSemesterProgressRecord[] = needsSeed
    ? ensureBatchSemesterProgressSeeded(actorUsername, new Date())
    : bpRows.map((r) => serializeBatchProgressRow(r));

  return {
    students,
    results,
    readmissionHistory,
    catalog,
    batchProgress,
  };
}

function loadCandidateInputs(
  notificationId: string,
  preloadedBase?: PreloadedAcademicBase,
  scopedStudentIds?: string[],
): {
  students: StudentRecord[];
  results: PaperResultRecord[];
  readmissionHistory: ReadmissionChainInput[];
  catalog: PaperCatalogRecord[];
  batchProgress: BatchSemesterProgressRecord[];
  optionalChoices: StudentOptionalChoiceRecord[];
  semesterOverrides: StudentSemesterOverrideRecord[];
  arrearAdjustments: StudentArrearAdjustmentRecord[];
  supplementarySelections: StudentSupplementarySelectionRecord[];
  earlierRegistrationPapersByStudent: Map<
    string,
    Array<{ semester: number; paperCode: string; paperName?: string }>
  >;
} {
  const cleanScopedIds = scopedStudentIds
    ? Array.from(new Set(scopedStudentIds.map((id) => String(id || '').trim()).filter(Boolean)))
    : null;
  const baseData =
    preloadedBase ??
    (cleanScopedIds ? loadScopedAcademicBase(cleanScopedIds) : loadAllStudentsAndResults());
  const { students, results, readmissionHistory } = baseData;
  const catalog = preloadedBase?.catalog ?? getAllPaperCatalog();
  const batchProgress =
    preloadedBase?.batchProgress ??
    ensureBatchSemesterProgressSeeded('system', new Date(), {
      students,
      results,
      readmissionHistory,
    });

  if (cleanScopedIds && cleanScopedIds.length === 0) {
    return {
      students,
      results,
      readmissionHistory,
      catalog,
      batchProgress,
      optionalChoices: [],
      semesterOverrides: [],
      arrearAdjustments: [],
      supplementarySelections: [],
      earlierRegistrationPapersByStudent: new Map(),
    };
  }

  const scopedPh = cleanScopedIds ? cleanScopedIds.map(() => '?').join(', ') : '';

  const choiceRows = (cleanScopedIds
    ? db
        .prepare(`SELECT * FROM student_optional_choices WHERE student_id IN (${scopedPh})`)
        .all(...cleanScopedIds)
    : db
        .prepare('SELECT * FROM student_optional_choices')
        .all()) as unknown as Array<Record<string, unknown>>;
  const optionalChoices: StudentOptionalChoiceRecord[] = choiceRows.map((r) => ({
    id: String(r.id),
    studentId: String(r.student_id),
    rollNo: String(r.roll_no || ''),
    programme: String(r.programme || ''),
    semester: Number(r.semester) || 1,
    optionalGroup: String(r.optional_group || ''),
    paperCode: String(r.paper_code || ''),
    chosenBy: String(r.chosen_by || ''),
    reason: String(r.reason || ''),
    isException: Number(r.is_exception) === 1,
    source: (String(r.source || 'manual') as StudentOptionalChoiceRecord['source']) || 'manual',
    notificationId: String(r.notification_id || ''),
    updatedAt: String(r.updated_at || ''),
  }));

  const overrideRows = (cleanScopedIds
    ? db
        .prepare(`SELECT * FROM student_semester_overrides WHERE student_id IN (${scopedPh})`)
        .all(...cleanScopedIds)
    : db
        .prepare('SELECT * FROM student_semester_overrides')
        .all()) as unknown as Array<Record<string, unknown>>;
  const semesterOverrides: StudentSemesterOverrideRecord[] = overrideRows.map((r) => ({
    studentId: String(r.student_id),
    overrideSemester: Number(r.override_semester) || 1,
    additionalSemesters: sanitizeSemesterArray(
      safeJsonParse<number[]>(r.additional_semesters_json, []),
      10,
    ),
    reason: String(r.reason || ''),
    updatedBy: String(r.updated_by || ''),
    updatedAt: String(r.updated_at || ''),
  }));

  const adjRows = (cleanScopedIds
    ? db
        .prepare(
          `SELECT * FROM student_arrear_adjustments
           WHERE (notification_id = ? OR notification_id = '') AND student_id IN (${scopedPh})`,
        )
        .all(notificationId, ...cleanScopedIds)
    : db
        .prepare(
          "SELECT * FROM student_arrear_adjustments WHERE notification_id = ? OR notification_id = ''",
        )
        .all(notificationId)) as unknown as Array<Record<string, unknown>>;
  const arrearAdjustments: StudentArrearAdjustmentRecord[] = adjRows.map((r) => ({
    id: String(r.id),
    notificationId: String(r.notification_id || ''),
    studentId: String(r.student_id),
    semester: Number(r.semester) || 1,
    paperCode: String(r.paper_code || ''),
    paperName: String(r.paper_name || ''),
    action: String(r.action) === 'remove' ? 'remove' : 'add',
    reason: String(r.reason || ''),
    createdBy: String(r.created_by || ''),
    createdAt: String(r.created_at || ''),
  }));

  const selRows = notificationId
    ? ((cleanScopedIds
        ? db
            .prepare(
              `SELECT * FROM student_supplementary_selections
               WHERE notification_id = ? AND student_id IN (${scopedPh})`,
            )
            .all(notificationId, ...cleanScopedIds)
        : db
            .prepare('SELECT * FROM student_supplementary_selections WHERE notification_id = ?')
            .all(notificationId)) as unknown as Array<Record<string, unknown>>)
    : [];
  const supplementarySelections: StudentSupplementarySelectionRecord[] = selRows.map((r) => ({
    id: String(r.id),
    notificationId: String(r.notification_id),
    studentId: String(r.student_id),
    selectedPaperCodes: safeJsonParse<string[]>(r.selected_paper_codes_json, []).map((c) =>
      String(c).toUpperCase(),
    ),
    untickedReasons: safeJsonParse<Record<string, string>>(r.unticked_reasons_json, {}),
    updatedBy: String(r.updated_by || ''),
    reason: String(r.reason || ''),
    updatedAt: String(r.updated_at || ''),
  }));

  const earlierRegistrationPapersByStudent = new Map<
    string,
    Array<{ semester: number; paperCode: string; paperName?: string }>
  >();
  try {
    const prevRegRows = (cleanScopedIds
      ? db
          .prepare(
            `SELECT er.student_id, er.semester, er.papers_snapshot_json
             FROM exam_registrations er
             INNER JOIN exam_notifications en ON en.id = er.notification_id
             WHERE er.notification_id != ? AND en.deleted_at IS NULL AND er.student_id IN (${scopedPh})`,
          )
          .all(notificationId, ...cleanScopedIds)
      : db
          .prepare(
            `SELECT er.student_id, er.semester, er.papers_snapshot_json
             FROM exam_registrations er
             INNER JOIN exam_notifications en ON en.id = er.notification_id
             WHERE er.notification_id != ? AND en.deleted_at IS NULL`,
          )
          .all(notificationId)) as unknown as Array<{
      student_id: string;
      semester: number;
      papers_snapshot_json: string;
    }>;
    for (const row of prevRegRows) {
      const snaps = safeJsonParse<Array<{ semester?: number; paperCode?: string; paperName?: string }>>(
        row.papers_snapshot_json,
        [],
      );
      if (snaps.length === 0) continue;
      const list = earlierRegistrationPapersByStudent.get(row.student_id) || [];
      for (const s of snaps) {
        if (s.paperCode) {
          list.push({
            semester: Number(s.semester || row.semester || 0),
            paperCode: String(s.paperCode),
            paperName: s.paperName ? String(s.paperName) : undefined,
          });
        }
      }
      earlierRegistrationPapersByStudent.set(row.student_id, list);
    }
  } catch {
    // ignore if table empty
  }

  return {
    students,
    results,
    readmissionHistory,
    catalog,
    batchProgress,
    optionalChoices,
    semesterOverrides,
    arrearAdjustments,
    supplementarySelections,
    earlierRegistrationPapersByStudent,
  };
}

export function syncStudentOptionalChoicesFromNotificationAndResults(
  notification?: ExamNotificationRecord | null,
  actorUsername = 'system',
  preloadedBase?: PreloadedAcademicBase,
  scopedStudentIds?: string[],
): void {
  const catalog = preloadedBase?.catalog ?? getAllPaperCatalog();
  const optCatalogByCourseSem = new Map<string, PaperCatalogRecord[]>();
  const optCatalogByCode = new Map<string, PaperCatalogRecord>();
  for (const p of catalog) {
    if (p.paperType !== 'optional' || !p.optionalGroup) continue;
    optCatalogByCode.set(p.paperCode.toUpperCase(), p);
    const key = `${p.courseKey}|${p.semester}`;
    const list = optCatalogByCourseSem.get(key) || [];
    list.push(p);
    optCatalogByCourseSem.set(key, list);
  }

  const cleanScopedIds = scopedStudentIds
    ? Array.from(new Set(scopedStudentIds.map((id) => String(id || '').trim()).filter(Boolean)))
    : null;
  if (cleanScopedIds && cleanScopedIds.length === 0) return;

  const baseData =
    preloadedBase ??
    (cleanScopedIds ? loadScopedAcademicBase(cleanScopedIds, actorUsername) : loadAllStudentsAndResults());
  const { students, results, readmissionHistory } = baseData;
  const stuById = new Map<string, StudentRecord>();
  const stuByReg = new Map<string, StudentRecord>();
  for (const s of students) {
    stuById.set(s.id, s);
    const cr = cleanRollMatch(s.regNo);
    if (cr) stuByReg.set(cr, s);
  }

  // Load existing choices once so unchanged rows never trigger SQLite write locks
  const existingChoices = new Map<
    string,
    { paperCode: string; isException: number; source: string; notificationId: string }
  >();
  const existingChoiceRows = (cleanScopedIds
    ? db
        .prepare(
          `SELECT student_id, semester, optional_group, paper_code, is_exception, source, notification_id
           FROM student_optional_choices
           WHERE student_id IN (${cleanScopedIds.map(() => '?').join(', ')})`,
        )
        .all(...cleanScopedIds)
    : db
        .prepare(
          'SELECT student_id, semester, optional_group, paper_code, is_exception, source, notification_id FROM student_optional_choices',
        )
        .all()) as unknown as Array<{
    student_id: string;
    semester: number;
    optional_group: string;
    paper_code: string;
    is_exception: number;
    source: string;
    notification_id: string;
  }>;
  for (const row of existingChoiceRows) {
    existingChoices.set(`${row.student_id}|${Number(row.semester) || 0}|${row.optional_group}`, {
      paperCode: String(row.paper_code || '').toUpperCase(),
      isException: Number(row.is_exception) || 0,
      source: String(row.source || ''),
      notificationId: String(row.notification_id || ''),
    });
  }

  const nowIso = new Date().toISOString();

  // Precompute notification candidate list outside any write transaction
  let notifRegularCands: Array<{
    studentId: string;
    regNo: string;
    regularSemester?: number | null;
    courseKey: 'LLB' | 'BALLB';
    notificationProgrammeKey?: NotificationProgrammeKey;
  }> = [];
  if (notification && notification.optionalPapersByTarget && !notification.deletedAt) {
    const notifOpts = notification.optionalPapersByTarget;
    if (Object.keys(notifOpts).length > 0) {
      const batchProgress =
        preloadedBase?.batchProgress ??
        ensureBatchSemesterProgressSeeded(actorUsername, new Date(), {
          students,
          results,
          readmissionHistory,
        });
      const inputs = loadCandidateInputs(
        notification.id,
        {
          students,
          results,
          readmissionHistory,
          catalog,
          batchProgress,
        },
        cleanScopedIds || undefined,
      );
      const lists = buildCandidateListsForNotification({
        notification,
        ...inputs,
      });
      notifRegularCands = lists.regular;
    }
  }

  const desiredByKey = new Map<
    string,
    {
      studentId: string;
      rollNo: string;
      programme: string;
      semester: number;
      optionalGroup: string;
      paperCode: string;
      reason: string;
      source: string;
      notificationId: string;
    }
  >();

  // 1) Populate from existing results where student took an optional paper
  for (const r of results) {
    const stu = stuById.get(r.studentId) || stuByReg.get(cleanRollMatch(r.regNo));
    if (!stu || stu.deleted) continue;
    const cKey = courseKeyOf(stu.course, stu.regNo);
    const opts = optCatalogByCourseSem.get(`${cKey}|${r.semester}`) || [];
    if (opts.length === 0) continue;

    const cleanCode = String(r.paperCode || '').trim().toUpperCase();
    const matchedOpt =
      opts.find((o) => o.paperCode.toUpperCase() === cleanCode) ||
      (() => {
        const nq = normKey(r.subject);
        if (nq.length < 4) return undefined;
        return opts.find(
          (o) =>
            normKey(o.paperName).includes(nq) ||
            nq.includes(normKey(o.paperName)) ||
            normKey(o.officialLabel).includes(nq),
        );
      })();
    if (!matchedOpt) continue;

    desiredByKey.set(`${stu.id}|${r.semester}|${matchedOpt.optionalGroup}`, {
      studentId: stu.id,
      rollNo: stu.regNo,
      programme: matchedOpt.programme,
      semester: r.semester,
      optionalGroup: matchedOpt.optionalGroup,
      paperCode: matchedOpt.paperCode.toUpperCase(),
      reason: `Detected from stored Semester ${r.semester} result`,
      source: 'result_history',
      notificationId: '',
    });
  }

  // 2) Populate from notification-level optional papers for Regular candidates
  if (notification && notification.optionalPapersByTarget && !notification.deletedAt && notifRegularCands.length > 0) {
    const notifOpts = notification.optionalPapersByTarget;
    for (const regCand of notifRegularCands) {
      const sem = regCand.regularSemester || 0;
      if (!sem) continue;
      const progKey = regCand.notificationProgrammeKey || regCand.courseKey;
      const targetCode = String(
        notifOpts[`${progKey}:${sem}`] || notifOpts[`${regCand.courseKey}:${sem}`] || '',
      )
        .trim()
        .toUpperCase();
      if (!targetCode) continue;
      const catOpt = optCatalogByCode.get(targetCode);
      if (!catOpt || catOpt.semester !== sem) continue;

      desiredByKey.set(`${regCand.studentId}|${sem}|${catOpt.optionalGroup}`, {
        studentId: regCand.studentId,
        rollNo: regCand.regNo,
        programme: catOpt.programme,
        semester: sem,
        optionalGroup: catOpt.optionalGroup,
        paperCode: catOpt.paperCode.toUpperCase(),
        reason: `Set for session via notification "${notification.title}"`,
        source: 'notification_session',
        notificationId: notification.id,
      });
    }
  }

  const pendingWrites: Array<(typeof desiredByKey extends Map<string, infer V> ? V : never)> = [];
  for (const [key, item] of desiredByKey.entries()) {
    const existing = existingChoices.get(key);
    if (existing) {
      if (existing.isException === 1) continue;
      if (
        existing.paperCode === item.paperCode &&
        existing.source === item.source &&
        existing.notificationId === item.notificationId
      ) {
        continue;
      }
    }
    pendingWrites.push(item);
  }

  if (pendingWrites.length > 0) {
    const upsertChoice = db.prepare(`
      INSERT INTO student_optional_choices (
        id, student_id, roll_no, programme, semester, optional_group, paper_code,
        chosen_by, reason, is_exception, source, notification_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      ON CONFLICT(student_id, semester, optional_group) DO UPDATE SET
        paper_code = excluded.paper_code,
        chosen_by = excluded.chosen_by,
        reason = excluded.reason,
        source = excluded.source,
        notification_id = excluded.notification_id,
        updated_at = excluded.updated_at
      WHERE student_optional_choices.is_exception = 0
    `);
    runInTransaction(() => {
      for (const item of pendingWrites) {
        upsertChoice.run(
          `opt_${crypto.randomUUID()}`,
          item.studentId,
          item.rollNo,
          item.programme,
          item.semester,
          item.optionalGroup,
          item.paperCode,
          actorUsername,
          item.reason,
          item.source,
          item.notificationId,
          nowIso,
        );
      }
    });
  }
  void readmissionHistory;
}

function deriveComponentStatusFromAllocations(params: {
  storedStatus: string;
  feeDue: number;
  activePaid: number;
  hasActiveAck: boolean;
  isPartialAck?: boolean;
}): ExamRegistrationStatus {
  const { storedStatus, feeDue, activePaid, hasActiveAck, isPartialAck = false } = params;
  if (storedStatus === 'Exempt' || storedStatus === 'Withdrawn') {
    return storedStatus;
  }
  const paid = Number((Number(activePaid) || 0).toFixed(2));
  const due = Number(feeDue) || 0;
  const isCoveredByAck = hasActiveAck && (!isPartialAck || (due > 0 && paid >= due));
  if (isCoveredByAck) return 'Acknowledged';
  if (due > 0 && paid >= due) return 'Paid';
  if (due === 0 && paid > 0) return 'Paid';
  if (paid > 0) return 'Partially Paid';
  return 'Eligible';
}

function recalculateRegistrationRowStatus(
  registrationId: string,
  nowIso: string,
): { feePaid: number; status: ExamRegistrationStatus } | null {
  const regRow = db
    .prepare('SELECT id, notification_id, student_id, fee_due, status FROM exam_registrations WHERE id = ?')
    .get(registrationId) as unknown as
    | { id: string; notification_id: string; student_id: string; fee_due: number; status: string }
    | undefined;
  if (!regRow) return null;

  const sumRow = db
    .prepare(
      `SELECT COALESCE(SUM(efa.allocated_amount), 0) AS total_paid
       FROM exam_fee_allocations efa
       INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
       WHERE efa.registration_id = ?
         AND efa.status = 'active'
         AND ef.deleted_at IS NULL
         AND ef.fee_type != 'Revaluation'
         AND COALESCE(ef.classification, '') != 'Ignored'`,
    )
    .get(registrationId) as unknown as { total_paid: number };

  const paid = Number((Number(sumRow?.total_paid) || 0).toFixed(2));
  const due = Number(regRow.fee_due) || 0;

  if (regRow.status === 'Exempt' || regRow.status === 'Withdrawn') {
    db.prepare('UPDATE exam_registrations SET fee_paid = ?, updated_at = ? WHERE id = ?').run(
      paid,
      nowIso,
      registrationId,
    );
    return { feePaid: paid, status: regRow.status as ExamRegistrationStatus };
  }

  const activeAck = db
    .prepare(
      `SELECT id, is_partial FROM exam_acknowledgements
       WHERE notification_id = ? AND student_id = ? AND status = 'Issued'
       LIMIT 1`,
    )
    .get(regRow.notification_id, regRow.student_id) as unknown as
    | { id: string; is_partial: number }
    | undefined;

  const isCoveredByAck =
    Boolean(activeAck) && (!Number(activeAck!.is_partial) || (due > 0 && paid >= due));
  let nextStatus: ExamRegistrationStatus = 'Eligible';
  if (isCoveredByAck) {
    nextStatus = 'Acknowledged';
  } else if (due > 0 && paid >= due) {
    nextStatus = 'Paid';
  } else if (due === 0 && paid > 0) {
    nextStatus = 'Paid';
  } else if (paid > 0) {
    nextStatus = 'Partially Paid';
  }

  db.prepare('UPDATE exam_registrations SET fee_paid = ?, status = ?, updated_at = ? WHERE id = ?').run(
    paid,
    nextStatus,
    nowIso,
    registrationId,
  );
  return { feePaid: paid, status: nextStatus };
}

export function recalculateNotificationRegistrationsFromAllocations(
  notificationId: string,
  studentIds?: string[],
  nowIso = new Date().toISOString(),
): void {
  const regs = studentIds && studentIds.length > 0
    ? (db
        .prepare(
          `SELECT id, student_id, fee_due, status
           FROM exam_registrations
           WHERE notification_id = ? AND student_id IN (${studentIds.map(() => '?').join(', ')})`,
        )
        .all(notificationId, ...studentIds) as unknown as Array<{
          id: string;
          student_id: string;
          fee_due: number;
          status: string;
        }>)
    : (db
        .prepare(
          `SELECT id, student_id, fee_due, status
           FROM exam_registrations
           WHERE notification_id = ?`,
        )
        .all(notificationId) as unknown as Array<{
          id: string;
          student_id: string;
          fee_due: number;
          status: string;
        }>);

  for (const reg of regs) {
    recalculateRegistrationRowStatus(reg.id, nowIso);
  }
}

export function refreshExamFeeClassifications(onlyFeeIds?: string[]): void {
  const targetIds = Array.isArray(onlyFeeIds)
    ? Array.from(new Set(onlyFeeIds.map((id) => String(id || '').trim()).filter(Boolean)))
    : null;
  if (targetIds && targetIds.length === 0) return;

  const feeSql = targetIds
    ? `SELECT id, receipt_date, capture, received_at, synced_at, created_at, amount,
              fee_head, fee_type, timing_classification, classification, classification_reason
       FROM exam_fees
       WHERE deleted_at IS NULL AND id IN (${targetIds.map(() => '?').join(', ')})`
    : `SELECT id, receipt_date, capture, received_at, synced_at, created_at, amount,
              fee_head, fee_type, timing_classification, classification, classification_reason
       FROM exam_fees
       WHERE deleted_at IS NULL`;

  const feeRows = (targetIds
    ? db.prepare(feeSql).all(...targetIds)
    : db.prepare(feeSql).all()) as unknown as Array<{
    id: string;
    receipt_date: string;
    capture: string;
    received_at: string;
    synced_at: string;
    created_at: string;
    amount: number;
    fee_head: string;
    fee_type: string;
    timing_classification: string;
    classification: string;
    classification_reason: string;
  }>;
  if (feeRows.length === 0) return;

  const hasRevalFees = feeRows.some(
    (r) =>
      String(r.fee_type || '').toLowerCase() === 'revaluation' ||
      String(r.fee_head || '').toLowerCase() === 'revaluation fee',
  );
  const hasNonRevalFees = feeRows.some(
    (r) =>
      String(r.fee_type || '').toLowerCase() !== 'revaluation' &&
      String(r.fee_head || '').toLowerCase() !== 'revaluation fee',
  );

  const allActiveNotifs = getAllExamNotifications('active');
  const openNotifications = allActiveNotifs.filter((n) => n.status === 'open');
  const openWindows = openNotifications
    .map((n) => computeNotificationPaymentWindow(n))
    .filter((w) => w.isConfigured);
  const revalOpenWindows = hasRevalFees
    ? allActiveNotifs
        .filter((n) => n.status !== 'draft')
        .flatMap((n) => evaluateNotificationResultsRelease(n).semesterWindows)
        .filter((w) => Boolean(w.releaseDate && w.revaluationEndDate))
        .map((w) => ({
          isConfigured: true,
          applyFrom: w.releaseDate,
          endDate: w.revaluationEndDate,
        }))
    : [];

  const allocMap = new Map<string, number>();
  if (hasNonRevalFees) {
    const allocSql = targetIds
      ? `SELECT efa.exam_fee_id, COALESCE(SUM(efa.allocated_amount), 0) AS total_allocated
         FROM exam_fee_allocations efa
         INNER JOIN exam_notifications en ON en.id = efa.notification_id
         INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
         WHERE efa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL
           AND efa.exam_fee_id IN (${targetIds.map(() => '?').join(', ')})
         GROUP BY efa.exam_fee_id`
      : `SELECT efa.exam_fee_id, COALESCE(SUM(efa.allocated_amount), 0) AS total_allocated
         FROM exam_fee_allocations efa
         INNER JOIN exam_notifications en ON en.id = efa.notification_id
         INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
         WHERE efa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL
         GROUP BY efa.exam_fee_id`;

    const activeAllocRows = (targetIds
      ? db.prepare(allocSql).all(...targetIds)
      : db.prepare(allocSql).all()) as unknown as Array<{
      exam_fee_id: string;
      total_allocated: number;
    }>;
    for (const r of activeAllocRows) {
      allocMap.set(String(r.exam_fee_id), Number(r.total_allocated) || 0);
    }
  }

  if (hasRevalFees) {
    const revalAllocSql = targetIds
      ? `SELECT rpa.exam_fee_id, COALESCE(SUM(rpa.allocated_amount), 0) AS total_allocated
         FROM revaluation_payment_allocations rpa
         INNER JOIN exam_notifications en ON en.id = rpa.notification_id
         INNER JOIN exam_fees ef ON ef.id = rpa.exam_fee_id
         WHERE rpa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL
           AND rpa.exam_fee_id IN (${targetIds.map(() => '?').join(', ')})
         GROUP BY rpa.exam_fee_id`
      : `SELECT rpa.exam_fee_id, COALESCE(SUM(rpa.allocated_amount), 0) AS total_allocated
         FROM revaluation_payment_allocations rpa
         INNER JOIN exam_notifications en ON en.id = rpa.notification_id
         INNER JOIN exam_fees ef ON ef.id = rpa.exam_fee_id
         WHERE rpa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL
         GROUP BY rpa.exam_fee_id`;

    const revalAllocRows = (targetIds
      ? db.prepare(revalAllocSql).all(...targetIds)
      : db.prepare(revalAllocSql).all()) as unknown as Array<{
      exam_fee_id: string;
      total_allocated: number;
    }>;
    for (const r of revalAllocRows) {
      const fId = String(r.exam_fee_id);
      allocMap.set(fId, Number(((allocMap.get(fId) || 0) + (Number(r.total_allocated) || 0)).toFixed(2)));
    }
  }

  const updates: Array<{
    id: string;
    timingClassification: string;
    classification: string;
    reason: string;
  }> = [];

  for (const row of feeRows) {
    const allocatedAmount = allocMap.get(String(row.id)) || 0;
    const isRevalFee =
      String(row.fee_type || '').toLowerCase() === 'revaluation' ||
      String(row.fee_head || '').toLowerCase() === 'revaluation fee';
    const computed = classifyExamFeeReceipt({
      receiptDate: String(row.receipt_date || ''),
      capture: String(row.capture || 'live') as ExamFeeCaptureMode,
      receivedAt: String(row.received_at || row.synced_at || row.created_at || ''),
      allocatedAmount,
      totalAmount: Number(row.amount) || 0,
      explicitClassification: String(row.classification || ''),
      openWindows: isRevalFee ? revalOpenWindows : openWindows,
    });
    if (
      row.timing_classification !== computed.timingClassification ||
      row.classification !== computed.classification ||
      row.classification_reason !== computed.reason
    ) {
      updates.push({
        id: row.id,
        timingClassification: computed.timingClassification,
        classification: computed.classification,
        reason: computed.reason,
      });
    }
  }

  if (updates.length > 0) {
    const upd = db.prepare(
      `UPDATE exam_fees
       SET timing_classification = ?, classification = ?, classification_reason = ?
       WHERE id = ?`,
    );
    runInTransaction(() => {
      for (const u of updates) {
        upd.run(u.timingClassification, u.classification, u.reason, u.id);
      }
    });
  }
}

export function getAutoIssueAckConfigFromDb(): {
  enabled: boolean;
  enabledSince: string;
} {
  try {
    const row = db
      .prepare("SELECT value_json FROM automation_settings WHERE key = 'prefs'")
      .get() as unknown as { value_json?: string } | undefined;
    const parsed = row?.value_json ? safeJsonParse<Record<string, unknown>>(row.value_json, {}) : {};
    const enabled =
      typeof parsed.autoIssueAckWhenPaid === 'boolean' ? parsed.autoIssueAckWhenPaid : true;
    const enabledSince =
      typeof parsed.autoIssueAckEnabledSince === 'string'
        ? parsed.autoIssueAckEnabledSince.trim()
        : '';
    return { enabled, enabledSince };
  } catch {
    return { enabled: true, enabledSince: '' };
  }
}

function loadUnresolvedReviewStudentSet(onlyStudentIds?: string[]): Set<string> {
  const result = new Set<string>();
  try {
    const rows = db
      .prepare(
        `SELECT f.matched_student_id AS review_matched_id,
                f.candidates_json,
                ef.matched_student_id AS fee_matched_id
         FROM fee_match_reviews f
         LEFT JOIN exam_fees ef ON ef.id = f.exam_fee_id
         WHERE f.status IN ('pending_review', 'conflict')
           AND (ef.id IS NULL OR ef.deleted_at IS NULL)`,
      )
      .all() as unknown as Array<{
      review_matched_id: string | null;
      candidates_json: string | null;
      fee_matched_id: string | null;
    }>;
    const filterSet =
      onlyStudentIds && onlyStudentIds.length > 0 ? new Set(onlyStudentIds) : null;
    for (const r of rows) {
      const m1 = String(r.review_matched_id || '').trim();
      const m2 = String(r.fee_matched_id || '').trim();
      if (m1 && (!filterSet || filterSet.has(m1))) result.add(m1);
      if (m2 && (!filterSet || filterSet.has(m2))) result.add(m2);
      if (r.candidates_json && r.candidates_json !== '[]') {
        const cands = safeJsonParse<Array<{ studentId?: string }>>(r.candidates_json, []);
        for (const c of cands) {
          const cid = String(c?.studentId || '').trim();
          if (cid && (!filterSet || filterSet.has(cid))) {
            result.add(cid);
          }
        }
      }
    }
  } catch {
    // Non-fatal
  }
  return result;
}

interface AutoAckEvaluation {
  eligibleToAutoIssue: boolean;
  readyToIssue: boolean;
  readyReason: string;
  blockReason: string;
  completingPaymentAt: string;
}

function evaluateCandidateAutoAckEligibility(params: {
  notification: ExamNotificationRecord;
  studentStatus: string;
  hasActiveAck: boolean;
  hasAnyVoidedAck: boolean;
  everyActiveCompPaid: boolean;
  hasPayableActiveComp: boolean;
  hasAllocationConfirmationNeeded: boolean;
  crossTypeSurplusSuggestionsCount: number;
  hasMissingOptional: boolean;
  hasUnresolvedReview: boolean;
  hasOutOfWindowMatch?: boolean;
  completingPaymentAt: string;
  config: { enabled: boolean; enabledSince: string };
}): AutoAckEvaluation {
  const {
    notification,
    studentStatus,
    hasActiveAck,
    hasAnyVoidedAck,
    everyActiveCompPaid,
    hasPayableActiveComp,
    hasAllocationConfirmationNeeded,
    crossTypeSurplusSuggestionsCount,
    hasMissingOptional,
    hasUnresolvedReview,
    hasOutOfWindowMatch = false,
    completingPaymentAt,
    config,
  } = params;

  if (hasActiveAck) {
    return {
      eligibleToAutoIssue: false,
      readyToIssue: false,
      readyReason: '',
      blockReason: '',
      completingPaymentAt,
    };
  }
  if (!hasPayableActiveComp) {
    return {
      eligibleToAutoIssue: false,
      readyToIssue: false,
      readyReason: '',
      blockReason: everyActiveCompPaid ? 'All exam components are Exempt or Withdrawn' : '',
      completingPaymentAt,
    };
  }
  if (studentStatus === 'Discontinued') {
    return {
      eligibleToAutoIssue: false,
      readyToIssue: false,
      readyReason: '',
      blockReason: 'Student status is Discontinued',
      completingPaymentAt,
    };
  }
  if (!everyActiveCompPaid) {
    let blockReason = '';
    if (hasAllocationConfirmationNeeded) {
      blockReason = 'Allocation needs manual confirmation';
    } else if (crossTypeSurplusSuggestionsCount > 0) {
      blockReason = 'Cross-type surplus suggestion awaits confirmation';
    } else if (hasUnresolvedReview) {
      blockReason = 'Receipt has unresolved match review / conflict';
    }
    return {
      eligibleToAutoIssue: false,
      readyToIssue: false,
      readyReason: '',
      blockReason,
      completingPaymentAt,
    };
  }
  if (hasAllocationConfirmationNeeded) {
    return {
      eligibleToAutoIssue: false,
      readyToIssue: false,
      readyReason: '',
      blockReason: 'Allocation needs manual confirmation',
      completingPaymentAt,
    };
  }
  if (crossTypeSurplusSuggestionsCount > 0) {
    return {
      eligibleToAutoIssue: false,
      readyToIssue: false,
      readyReason: '',
      blockReason: 'Cross-type surplus suggestion awaits confirmation',
      completingPaymentAt,
    };
  }
  if (hasMissingOptional) {
    return {
      eligibleToAutoIssue: false,
      readyToIssue: false,
      readyReason: '',
      blockReason: 'Required optional paper is missing',
      completingPaymentAt,
    };
  }
  if (hasUnresolvedReview) {
    return {
      eligibleToAutoIssue: false,
      readyToIssue: false,
      readyReason: '',
      blockReason: 'Receipt has unresolved match review / conflict',
      completingPaymentAt,
    };
  }
  if (hasOutOfWindowMatch) {
    return {
      eligibleToAutoIssue: false,
      readyToIssue: false,
      readyReason: '',
      blockReason: 'Out-of-window payment match (Reconcile needed)',
      completingPaymentAt,
    };
  }
  if (notification.status !== 'open' || Boolean(notification.deletedAt)) {
    return {
      eligibleToAutoIssue: false,
      readyToIssue: false,
      readyReason: '',
      blockReason: 'Notification is not open',
      completingPaymentAt,
    };
  }
  if (hasAnyVoidedAck) {
    return {
      eligibleToAutoIssue: false,
      readyToIssue: false,
      readyReason: '',
      blockReason: 'Previous acknowledgement was voided — use Reissue instead',
      completingPaymentAt,
    };
  }
  if (!config.enabled) {
    return {
      eligibleToAutoIssue: false,
      readyToIssue: true,
      readyReason: 'Auto-issuing acknowledgements is turned OFF',
      blockReason: '',
      completingPaymentAt,
    };
  }
  if (
    config.enabledSince &&
    (!completingPaymentAt || completingPaymentAt < config.enabledSince)
  ) {
    return {
      eligibleToAutoIssue: false,
      readyToIssue: true,
      readyReason: 'Paid before auto-issuing was enabled',
      blockReason: '',
      completingPaymentAt,
    };
  }
  return {
    eligibleToAutoIssue: true,
    readyToIssue: true,
    readyReason: 'Eligible for automatic acknowledgement',
    blockReason: '',
    completingPaymentAt,
  };
}

export function tryAutoIssueAcknowledgementsForStudents(params: {
  notificationId: string;
  studentIds?: string[];
  ipAddress?: string | null;
  suppressLiveEvent?: boolean;
}): { issuedCount: number; issuedStudentIds: string[] } {
  const { notificationId, studentIds, ipAddress = null, suppressLiveEvent = false } = params;
  const notif = getExamNotificationById(notificationId);
  if (!notif || notif.status !== 'open' || notif.deletedAt) {
    return { issuedCount: 0, issuedStudentIds: [] };
  }
  const config = getAutoIssueAckConfigFromDb();
  if (!config.enabled) {
    return { issuedCount: 0, issuedStudentIds: [] };
  }

  const cleanFilter = studentIds
    ? Array.from(new Set(studentIds.map((id) => String(id || '').trim()).filter(Boolean)))
    : null;
  if (cleanFilter && cleanFilter.length === 0) {
    return { issuedCount: 0, issuedStudentIds: [] };
  }

  // Fast SQL pre-filter: find students in this notification who:
  // 1) have at least one active payable reg row (not Withdrawn/Exempt, fee_due > 0)
  // 2) have NO unpaid active reg row (fee_due > fee_paid + 0.009)
  // 3) have NO existing Issued or Voided acknowledgement row in this notification
  // 4) have NO active allocation with needs_confirmation = 1
  const stuFilterSql = cleanFilter
    ? ` AND er.student_id IN (${cleanFilter.map(() => '?').join(', ')})`
    : '';

  const preCandRows = db
    .prepare(
      `SELECT er.student_id,
              st.status AS student_status,
              SUM(CASE WHEN er.status NOT IN ('Withdrawn', 'Exempt') AND er.fee_due > 0 THEN 1 ELSE 0 END) AS payable_cnt,
              SUM(CASE WHEN er.status NOT IN ('Withdrawn', 'Exempt') AND er.fee_due > 0 AND er.fee_paid + 0.009 < er.fee_due THEN 1 ELSE 0 END) AS unpaid_cnt,
              SUM(CASE WHEN er.status NOT IN ('Withdrawn', 'Exempt') AND er.fee_due = 0 AND er.fee_paid > 0 THEN 1 ELSE 0 END) AS zero_paid_cnt
       FROM exam_registrations er
       INNER JOIN students st ON st.id = er.student_id
       WHERE er.notification_id = ?
         AND st.deleted = 0
         ${stuFilterSql}
       GROUP BY er.student_id
       HAVING (payable_cnt > 0 OR zero_paid_cnt > 0)
          AND unpaid_cnt = 0
          AND st.status != 'Discontinued'
          AND NOT EXISTS (
            SELECT 1 FROM exam_acknowledgements ack
            WHERE ack.notification_id = ? AND ack.student_id = er.student_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM exam_fee_allocations efa
            WHERE efa.notification_id = ? AND efa.student_id = er.student_id
              AND efa.status = 'active' AND efa.needs_confirmation = 1
          )`,
    )
    .all(notificationId, ...(cleanFilter || []), notificationId, notificationId) as unknown as Array<{
    student_id: string;
    student_status: string;
  }>;

  if (preCandRows.length === 0) {
    return { issuedCount: 0, issuedStudentIds: [] };
  }

  const candStuIds = preCandRows.map((r) => String(r.student_id));
  const candPh = candStuIds.map(() => '?').join(', ');

  // Quick completing payment timestamp check via SQL before running candidate hydration
  const tsRows = db
    .prepare(
      `SELECT efa.student_id,
              MAX(
                CASE
                  WHEN COALESCE(NULLIF(efa.confirmed_at, ''), CASE WHEN efa.match_mode = 'manual' THEN efa.updated_at ELSE '' END)
                     > COALESCE(NULLIF(ef.received_at, ''), NULLIF(ef.synced_at, ''), ef.created_at, efa.created_at)
                  THEN COALESCE(NULLIF(efa.confirmed_at, ''), CASE WHEN efa.match_mode = 'manual' THEN efa.updated_at ELSE '' END)
                  ELSE COALESCE(NULLIF(ef.received_at, ''), NULLIF(ef.synced_at, ''), ef.created_at, efa.created_at)
                END
              ) AS completing_at
       FROM exam_fee_allocations efa
       INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
       WHERE efa.notification_id = ?
         AND efa.student_id IN (${candPh})
         AND efa.status = 'active'
         AND ef.deleted_at IS NULL
         AND COALESCE(ef.classification, '') != 'Ignored'
       GROUP BY efa.student_id`,
    )
    .all(notificationId, ...candStuIds) as unknown as Array<{
    student_id: string;
    completing_at: string | null;
  }>;
  const completingAtByStu = new Map<string, string>();
  for (const r of tsRows) {
    completingAtByStu.set(String(r.student_id), String(r.completing_at || ''));
  }

  const unresolvedSet = loadUnresolvedReviewStudentSet(candStuIds);
  const timeQualifiedIds = candStuIds.filter((sid) => {
    if (unresolvedSet.has(sid)) return false;
    const compAt = completingAtByStu.get(sid) || '';
    if (config.enabledSince && (!compAt || compAt < config.enabledSince)) {
      return false;
    }
    return true;
  });

  if (timeQualifiedIds.length === 0) {
    return { issuedCount: 0, issuedStudentIds: [] };
  }

  // Hydrate ONLY the ready subset of students cleanly (O(k) instead of O(N))
  const combinedList = buildCombinedCandidatesForStudentIds(notif, timeQualifiedIds);
  const combinedMap = new Map<string, CombinedExamCandidate>();
  for (const c of combinedList) {
    combinedMap.set(c.studentId, c);
  }

  const issuedStudentIds: string[] = [];
  for (const sid of timeQualifiedIds) {
    const comb = combinedMap.get(sid);
    if (!comb) continue;
    if (comb.acknowledgement || comb.voidedAcknowledgement) continue;
    if (comb.overallStatus !== 'Paid') continue;
    if (comb.hasAllocationConfirmationNeeded) continue;
    if ((comb.crossTypeSurplusSuggestions || []).length > 0) continue;
    if (comb.hasOutOfWindowMatch || comb.hasAckConflict) continue;
    if (comb.regularComponents.some((rc) => rc.missingOptionalGroups.length > 0)) continue;
    if (comb.studentStatus === 'Discontinued') continue;
    const hasPayableActiveComp =
      comb.regularComponents.some((rc) => rc.registrationStatus !== 'Withdrawn' && rc.registrationStatus !== 'Exempt') ||
      comb.supplementaryComponents.some(
        (sc) =>
          sc.registrationStatus !== 'Withdrawn' &&
          sc.registrationStatus !== 'Exempt' &&
          (sc.selectedPaperCodes.length > 0 || sc.feeDue > 0),
      );
    if (!hasPayableActiveComp) continue;

    try {
      issueNotificationAcknowledgement({
        notificationId: notif.id,
        studentId: sid,
        partial: false,
        reason: 'Auto-issued when full exam fee paid',
        actor: { id: null, username: 'auto', role: 'system' },
        ipAddress,
        skipSync: true,
        precomputedCombined: comb,
        suppressLiveEvent: true,
      });
      issuedStudentIds.push(sid);
    } catch {
      // Non-fatal: e.g. concurrent conflict
    }
  }

  if (issuedStudentIds.length > 0 && !suppressLiveEvent) {
    publishExamLiveEvent({
      type: 'ack_issued',
      notificationId: notif.id,
      studentIds: issuedStudentIds,
      count: issuedStudentIds.length,
    });
  }

  return { issuedCount: issuedStudentIds.length, issuedStudentIds };
}

export function attachExamFeeToRegistration(params: {
  examFeeId: string;
  registrationId: string;
  amount?: number;
  reason: string;
  confirmClosedAdjustment?: boolean;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  allocation: Record<string, unknown>;
  registrationStatus: ExamRegistrationStatus;
  feePaid: number;
} {
  const cleanReason = safeTruncate(params.reason, 250);
  if (!cleanReason) {
    throw new Error('BAD_REQUEST: A mandatory reason is required to attach a payment.');
  }

  const fee = db
    .prepare('SELECT * FROM exam_fees WHERE id = ?')
    .get(params.examFeeId) as unknown as Record<string, unknown> | undefined;
  if (!fee) {
    throw new Error('NOT_FOUND: Fee receipt not found.');
  }
  if (fee.deleted_at) {
    throw new Error('BAD_REQUEST: Cannot attach a deleted fee receipt. Restore it first.');
  }
  if (
    String(fee.fee_type || '').toLowerCase() === 'revaluation' ||
    String(fee.fee_head || '').toLowerCase() === 'revaluation fee'
  ) {
    throw new Error(
      'BAD_REQUEST: Revaluation Fee receipts cannot be attached to Regular/Supplementary exam registrations.',
    );
  }

  const reg = db
    .prepare('SELECT * FROM exam_registrations WHERE id = ?')
    .get(params.registrationId) as unknown as Record<string, unknown> | undefined;
  if (!reg) {
    throw new Error('NOT_FOUND: Exam registration component not found.');
  }

  const notif = getExamNotificationById(String(reg.notification_id));
  if (!notif) {
    throw new Error('NOT_FOUND: Parent exam notification not found or deleted.');
  }
  if (notif.status === 'closed' && !params.confirmClosedAdjustment) {
    throw new Error(
      'BAD_REQUEST: Notification is closed and allocations are frozen. Confirm explicit admin adjustment to modify it.',
    );
  }
  if (String(reg.status) === 'Withdrawn') {
    throw new Error('BAD_REQUEST: Cannot attach a payment to a Withdrawn registration.');
  }
  const feeMatchedStuId = String(fee.matched_student_id || '').trim();
  if (feeMatchedStuId && feeMatchedStuId !== String(reg.student_id)) {
    throw new Error(
      'BAD_REQUEST: Receipt is currently matched to a different student. Unlink or reassign the receipt student match before attaching it here.',
    );
  }

  const usedRow = db
    .prepare(
      `SELECT COALESCE(SUM(efa.allocated_amount), 0) AS used
       FROM exam_fee_allocations efa
       INNER JOIN exam_notifications en ON en.id = efa.notification_id
       INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
       WHERE efa.exam_fee_id = ? AND efa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL`,
    )
    .get(params.examFeeId) as unknown as { used: number };
  const totalAmount = Number(fee.amount) || 0;
  const used = Number(usedRow?.used) || 0;
  const available = Math.max(0, Number((totalAmount - used).toFixed(2)));
  if (available <= 0.009) {
    throw new Error('BAD_REQUEST: This receipt has no remaining unallocated balance.');
  }

  const regPaidRow = db
    .prepare(
      `SELECT COALESCE(SUM(allocated_amount), 0) AS paid
       FROM exam_fee_allocations
       WHERE registration_id = ? AND status = 'active'`,
    )
    .get(params.registrationId) as unknown as { paid: number };
  const regPaidSoFar = Number(regPaidRow?.paid) || 0;
  const regNeed = Math.max(0, Number(((Number(reg.fee_due) || 0) - regPaidSoFar).toFixed(2)));

  let requestedAmount =
    params.amount !== undefined && params.amount !== null
      ? Number(Number(params.amount).toFixed(2))
      : regNeed > 0
        ? Math.min(available, regNeed)
        : available;
  if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
    throw new Error('BAD_REQUEST: Allocation amount must be greater than zero.');
  }
  if (requestedAmount > available + 0.009) {
    throw new Error(
      `BAD_REQUEST: Requested amount (₹${requestedAmount}) exceeds remaining receipt balance (₹${available}).`,
    );
  }
  requestedAmount = Math.min(available, requestedAmount);

  const nowIso = new Date().toISOString();
  let allocId = '';
  let regResult: { feePaid: number; status: ExamRegistrationStatus } = {
    feePaid: regPaidSoFar,
    status: (String(reg.status || 'Eligible') as ExamRegistrationStatus),
  };

  runInTransaction(() => {
    const existingActive = db
      .prepare(
        `SELECT id, allocated_amount FROM exam_fee_allocations
         WHERE exam_fee_id = ? AND registration_id = ? AND status = 'active'`,
      )
      .get(params.examFeeId, params.registrationId) as unknown as
      | { id: string; allocated_amount: number }
      | undefined;

    const newTotalForPair = Number(
      ((existingActive ? Number(existingActive.allocated_amount) : 0) + requestedAmount).toFixed(2),
    );
    if (existingActive) {
      allocId = existingActive.id;
      db.prepare(
        `UPDATE exam_fee_allocations
         SET allocated_amount = ?, match_mode = 'manual', allocated_by = ?, notes = ?, updated_at = ?
         WHERE id = ?`,
      ).run(newTotalForPair, params.actor.username, cleanReason, nowIso, allocId);
    } else {
      allocId = `alloc_${crypto.randomUUID()}`;
      db.prepare(
        `INSERT INTO exam_fee_allocations (
          id, exam_fee_id, registration_id, notification_id, student_id, kind, semester,
          allocated_amount, match_mode, allocated_by, notes, status,
          unlink_reason, unlinked_by, unlinked_at, cleanup_batch_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, 'active', '', '', '', '', ?, ?)`,
      ).run(
        allocId,
        params.examFeeId,
        params.registrationId,
        String(reg.notification_id),
        String(reg.student_id),
        String(reg.kind),
        Number(reg.semester) || 0,
        requestedAmount,
        params.actor.username,
        cleanReason,
        nowIso,
        nowIso,
      );
    }

    db.prepare('UPDATE exam_fees SET historical_override = 1, updated_at = ? WHERE id = ?').run(
      nowIso,
      params.examFeeId,
    );

    const nextReg = recalculateRegistrationRowStatus(params.registrationId, nowIso);
    if (nextReg) regResult = nextReg;
    tryAutoIssueAcknowledgementsForStudents({
      notificationId: String(reg.notification_id),
      studentIds: [String(reg.student_id)],
      ipAddress: params.ipAddress ?? null,
    });
  });

  refreshExamFeeClassifications([params.examFeeId]);
  recordNotificationPaymentDelta(String(reg.notification_id), [String(reg.student_id)]);

  const savedAllocRaw = db
    .prepare('SELECT * FROM exam_fee_allocations WHERE id = ?')
    .get(allocId) as unknown as Record<string, unknown>;
  const savedAlloc: Record<string, unknown> = {
    id: String(savedAllocRaw.id),
    examFeeId: String(savedAllocRaw.exam_fee_id),
    registrationId: String(savedAllocRaw.registration_id),
    notificationId: String(savedAllocRaw.notification_id),
    studentId: String(savedAllocRaw.student_id),
    kind: String(savedAllocRaw.kind),
    semester: Number(savedAllocRaw.semester) || 0,
    allocatedAmount: Number(savedAllocRaw.allocated_amount) || 0,
    matchMode: String(savedAllocRaw.match_mode || 'manual'),
    allocatedBy: String(savedAllocRaw.allocated_by || ''),
    notes: String(savedAllocRaw.notes || ''),
    status: String(savedAllocRaw.status || 'active'),
    createdAt: String(savedAllocRaw.created_at || ''),
    updatedAt: String(savedAllocRaw.updated_at || ''),
  };

  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: 'EXAM_FEE_ALLOCATION_ATTACHED',
    target: `${params.examFeeId}->${params.registrationId}`,
    details: `Manually attached ₹${requestedAmount} from receipt ${String(fee.receipt_no || params.examFeeId)} to ${String(reg.kind)} Sem ${Number(reg.semester) || 0}`,
    before: { receiptId: fee.receipt_id, availableBefore: available, regPaidBefore: regPaidSoFar },
    after: savedAlloc,
    reason: cleanReason,
    ipAddress: params.ipAddress ?? null,
  });

  publishExamLiveEvent({
    type: 'allocation_changed',
    notificationId: String(reg.notification_id),
    studentIds: [String(reg.student_id)],
    feeIds: [params.examFeeId],
  });

  return {
    allocation: savedAlloc,
    registrationStatus: regResult.status,
    feePaid: regResult.feePaid,
  };
}

export function unlinkExamFeeAllocation(params: {
  allocationId: string;
  reason: string;
  confirmClosedAdjustment?: boolean;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  allocation: Record<string, unknown>;
  registrationStatus: ExamRegistrationStatus;
  feePaid: number;
} {
  const cleanReason = safeTruncate(params.reason, 250);
  if (!cleanReason) {
    throw new Error('BAD_REQUEST: A mandatory reason is required to unlink a payment allocation.');
  }

  const before = db
    .prepare('SELECT * FROM exam_fee_allocations WHERE id = ?')
    .get(params.allocationId) as unknown as Record<string, unknown> | undefined;
  if (!before) {
    throw new Error('NOT_FOUND: Payment allocation record not found.');
  }
  if (String(before.status) !== 'active') {
    throw new Error('BAD_REQUEST: This payment allocation is already unlinked.');
  }

  const notif = getExamNotificationById(String(before.notification_id));
  if (notif && notif.status === 'closed' && !params.confirmClosedAdjustment) {
    throw new Error(
      'BAD_REQUEST: Notification is closed and allocations are frozen. Confirm explicit admin adjustment to unlink.',
    );
  }

  const activeAck = db
    .prepare(
      `SELECT id, acknowledgement_no, is_partial FROM exam_acknowledgements
       WHERE notification_id = ? AND student_id = ? AND status = 'Issued'
       LIMIT 1`,
    )
    .get(String(before.notification_id), String(before.student_id)) as unknown as
    | { id: string; acknowledgement_no: string; is_partial: number }
    | undefined;
  if (activeAck && !Number(activeAck.is_partial)) {
    throw new Error(
      `CONFLICT: Acknowledgement ${activeAck.acknowledgement_no} is currently Issued for this student. Void the acknowledgement before unlinking payments.`,
    );
  }

  const nowIso = new Date().toISOString();
  let regResult: { feePaid: number; status: ExamRegistrationStatus } = {
    feePaid: 0,
    status: 'Eligible',
  };

  runInTransaction(() => {
    db.prepare(
      `UPDATE exam_fee_allocations
       SET status = 'unlinked',
           unlink_reason = ?,
           unlinked_by = ?,
           unlinked_at = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(cleanReason, params.actor.username, nowIso, nowIso, params.allocationId);

    const nextReg = recalculateRegistrationRowStatus(String(before.registration_id), nowIso);
    if (nextReg) regResult = nextReg;
  });

  refreshExamFeeClassifications([String(before.exam_fee_id)]);
  recordNotificationPaymentDelta(String(before.notification_id), [String(before.student_id)]);

  const afterRaw = db
    .prepare('SELECT * FROM exam_fee_allocations WHERE id = ?')
    .get(params.allocationId) as unknown as Record<string, unknown>;
  const after: Record<string, unknown> = {
    id: String(afterRaw.id),
    examFeeId: String(afterRaw.exam_fee_id),
    registrationId: String(afterRaw.registration_id),
    notificationId: String(afterRaw.notification_id),
    studentId: String(afterRaw.student_id),
    kind: String(afterRaw.kind),
    semester: Number(afterRaw.semester) || 0,
    allocatedAmount: Number(afterRaw.allocated_amount) || 0,
    matchMode: String(afterRaw.match_mode || 'auto'),
    allocatedBy: String(afterRaw.allocated_by || ''),
    notes: String(afterRaw.notes || ''),
    status: String(afterRaw.status || 'unlinked'),
    unlinkReason: String(afterRaw.unlink_reason || ''),
    unlinkedBy: String(afterRaw.unlinked_by || ''),
    unlinkedAt: String(afterRaw.unlinked_at || ''),
    createdAt: String(afterRaw.created_at || ''),
    updatedAt: String(afterRaw.updated_at || ''),
  };

  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: 'EXAM_FEE_ALLOCATION_UNLINKED',
    target: params.allocationId,
    details: `Unlinked ₹${Number(before.allocated_amount) || 0} from registration ${String(before.registration_id)}`,
    before,
    after,
    reason: cleanReason,
    ipAddress: params.ipAddress ?? null,
  });

  publishExamLiveEvent({
    type: 'allocation_changed',
    notificationId: String(before.notification_id),
    studentIds: [String(before.student_id)],
    feeIds: [String(before.exam_fee_id)],
  });

  return {
    allocation: after,
    registrationStatus: regResult.status,
    feePaid: regResult.feePaid,
  };
}

export function moveExamFeeAllocation(params: {
  allocationId: string;
  targetRegistrationId: string;
  reason: string;
  confirmClosedAdjustment?: boolean;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  unlinked: Record<string, unknown>;
  attached: Record<string, unknown>;
} {
  const cleanReason = safeTruncate(params.reason, 250);
  if (!cleanReason) {
    throw new Error('BAD_REQUEST: A mandatory reason is required to move a payment allocation.');
  }
  const existing = db
    .prepare('SELECT * FROM exam_fee_allocations WHERE id = ? AND status = ?')
    .get(params.allocationId, 'active') as unknown as Record<string, unknown> | undefined;
  if (!existing) {
    throw new Error('NOT_FOUND: Active payment allocation not found.');
  }
  if (String(existing.registration_id) === params.targetRegistrationId) {
    throw new Error('BAD_REQUEST: Source and target registration components are identical.');
  }

  const unlinked = unlinkExamFeeAllocation({
    allocationId: params.allocationId,
    reason: `Moved: ${cleanReason}`,
    confirmClosedAdjustment: params.confirmClosedAdjustment,
    actor: params.actor,
    ipAddress: params.ipAddress,
  });

  const attached = attachExamFeeToRegistration({
    examFeeId: String(existing.exam_fee_id),
    registrationId: params.targetRegistrationId,
    amount: Number(existing.allocated_amount) || undefined,
    reason: `Moved: ${cleanReason}`,
    confirmClosedAdjustment: params.confirmClosedAdjustment,
    actor: params.actor,
    ipAddress: params.ipAddress,
  });

  return {
    unlinked: unlinked.allocation,
    attached: attached.allocation,
  };
}

interface ReconcileUndoPayload {
  notificationId: string;
  unlinkedAllocations: Array<{
    allocationId: string;
    examFeeId: string;
    registrationId: string;
    notificationId: string;
    studentId: string;
    kind: string;
    semester: number;
    allocatedAmount: number;
    matchMode: string;
    allocatedBy: string;
    notes: string;
    needsConfirmation?: boolean;
    confirmationReason?: string;
    confirmedBy?: string;
    confirmedAt?: string;
  }>;
  trimmedAllocations: Array<{
    allocationId: string;
    examFeeId: string;
    registrationId: string;
    previousAmount: number;
    nextAmount: number;
    previousNeedsConfirmation?: boolean;
    previousConfirmationReason?: string;
    nextNeedsConfirmation?: boolean;
    nextConfirmationReason?: string;
  }>;
  createdAllocations: Array<{
    allocationId: string;
    examFeeId: string;
    registrationId: string;
    addedAmount: number;
    existedBefore: boolean;
    previousAmount: number;
    previousNeedsConfirmation?: boolean;
    previousConfirmationReason?: string;
    nextNeedsConfirmation?: boolean;
    nextConfirmationReason?: string;
  }>;
  updatedFlagAllocations?: Array<{
    allocationId: string;
    registrationId: string;
    previousNeedsConfirmation: boolean;
    previousConfirmationReason: string;
    nextNeedsConfirmation: boolean;
    nextConfirmationReason: string;
  }>;
}

interface PlannedTargetReg {
  regId: string;
  studentId: string;
  rollNo: string;
  kind: 'Regular' | 'Supplementary';
  semester: number;
  papersJson: string;
  feeDue: number;
  currentStatus: string;
}

interface PlannedUnlinkOp {
  allocationId: string;
  examFeeId: string;
  registrationId: string;
  notificationId: string;
  studentId: string;
  kind: 'Regular' | 'Supplementary';
  semester: number;
  previousAmount: number;
  matchMode: string;
  allocatedBy: string;
  notes: string;
  reason: string;
  isReallocation?: boolean;
  previousNeedsConfirmation?: boolean;
  previousConfirmationReason?: string;
  previousConfirmedBy?: string;
  previousConfirmedAt?: string;
}

interface PlannedTrimOp {
  allocationId: string;
  examFeeId: string;
  registrationId: string;
  studentId: string;
  kind: 'Regular' | 'Supplementary';
  semester: number;
  previousAmount: number;
  nextAmount: number;
  reason: string;
  isReallocation?: boolean;
  needsConfirmation?: boolean;
  confirmationReason?: string;
  previousNeedsConfirmation?: boolean;
  previousConfirmationReason?: string;
}

interface PlannedAddOp {
  examFeeId: string;
  registrationId: string;
  notificationId: string;
  studentId: string;
  kind: 'Regular' | 'Supplementary';
  semester: number;
  addedAmount: number;
  existedBefore: boolean;
  existingAllocId: string;
  previousPairAmount: number;
  reason: string;
  needsConfirmation?: boolean;
  confirmationReason?: string;
  previousNeedsConfirmation?: boolean;
  previousConfirmationReason?: string;
}

interface PlannedFlagUpdateOp {
  allocationId: string;
  examFeeId: string;
  registrationId: string;
  studentId: string;
  previousNeedsConfirmation: boolean;
  previousConfirmationReason: string;
  nextNeedsConfirmation: boolean;
  nextConfirmationReason: string;
}

interface NotificationReconcilePlan {
  notification: ExamNotificationRecord;
  paymentWindow: ReturnType<typeof computeNotificationPaymentWindow>;
  targetRegs: PlannedTargetReg[];
  staleZeroDeleteIds: string[];
  unlinks: PlannedUnlinkOp[];
  trims: PlannedTrimOp[];
  additions: PlannedAddOp[];
  flagUpdates: PlannedFlagUpdateOp[];
  protectedStudentIds: Set<string>;
  ackConflictStudentMap: Map<string, string>;
  outOfWindowStudentSet: Set<string>;
  preview: ReconcilePreviewResult;
}

function getLatestReconcileBatchForNotification(
  notificationId: string,
): ReconcileBatchSummary | null {
  try {
    const row = db
      .prepare(
        `SELECT id, notification_id, created_by, created_at, summary_json, undone_at, undone_by
         FROM legacy_cleanup_batches
         WHERE mode = 'reconcile_applied' AND notification_id = ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(notificationId) as unknown as
      | {
          id: string;
          notification_id: string;
          created_by: string;
          created_at: string;
          summary_json: string;
          undone_at: string;
          undone_by: string;
        }
      | undefined;
    if (!row) return null;
    const summary = safeJsonParse<{
      reason?: string;
      summaryLines?: string[];
      receiptsBecomingHistorical?: number;
      studentsPaidToNotPaid?: number;
    }>(row.summary_json, {});
    return {
      id: String(row.id),
      notificationId: String(row.notification_id || notificationId),
      createdBy: String(row.created_by || ''),
      createdAt: String(row.created_at || ''),
      reason: String(summary.reason || ''),
      undoneAt: String(row.undone_at || ''),
      undoneBy: String(row.undone_by || ''),
      summaryLines: Array.isArray(summary.summaryLines) ? summary.summaryLines : [],
      receiptsBecomingHistorical: Number(summary.receiptsBecomingHistorical) || 0,
      studentsPaidToNotPaid: Number(summary.studentsPaidToNotPaid) || 0,
    };
  } catch {
    return null;
  }
}

function computeNotificationReconcilePlan(
  notificationId: string,
  preloadedBase?: PreloadedAcademicBase,
  precomputed?: {
    notification?: ExamNotificationRecord;
    inputs: ReturnType<typeof loadCandidateInputs>;
    computed: ReturnType<typeof buildCandidateListsForNotification>;
  },
): NotificationReconcilePlan | null {
  const notification = precomputed?.notification || getExamNotificationById(notificationId);
  if (!notification) return null;

  const inputs = precomputed?.inputs ?? loadCandidateInputs(notification.id, preloadedBase);
  const computed =
    precomputed?.computed ??
    buildCandidateListsForNotification({
      notification,
      ...inputs,
    });
  const paymentWindow = computeNotificationPaymentWindow(notification);
  const { activeByStudent } = loadAcknowledgementsForNotification(notification.id);
  const protectedStudentIds = new Set<string>(activeByStudent.keys());

  const existingRegRows = db
    .prepare('SELECT * FROM exam_registrations WHERE notification_id = ?')
    .all(notification.id) as unknown as Array<Record<string, unknown>>;
  const existingByKey = new Map<string, Record<string, unknown>>();
  for (const r of existingRegRows) {
    existingByKey.set(`${String(r.student_id)}|${String(r.kind)}|${Number(r.semester) || 0}`, r);
  }

  const targetRegs: PlannedTargetReg[] = [];
  const staleZeroDeleteIds: string[] = [];

  for (const rc of computed.regular) {
    const sem = rc.regularSemester || rc.effectiveSemester || 0;
    const key = `${rc.studentId}|Regular|${sem}`;
    const existing = existingByKey.get(key);
    const regId = existing ? String(existing.id) : `reg_${crypto.randomUUID()}`;
    targetRegs.push({
      regId,
      studentId: rc.studentId,
      rollNo: rc.regNo,
      kind: 'Regular',
      semester: sem,
      papersJson: JSON.stringify(rc.papers),
      feeDue: Number(rc.feeDue ?? 1000),
      currentStatus: existing ? String(existing.status || 'Eligible') : 'Eligible',
    });
  }

  for (const ac of computed.arrears) {
    const staleZero = existingByKey.get(`${ac.studentId}|Supplementary|0`);
    if (staleZero && !protectedStudentIds.has(ac.studentId)) {
      const staleAllocCnt = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE registration_id = ? AND status = 'active'",
        )
        .get(String(staleZero.id)) as unknown as { cnt: number };
      if (Number(staleAllocCnt?.cnt || 0) === 0) {
        staleZeroDeleteIds.push(String(staleZero.id));
      }
    }
    const sems = Array.from(new Set(ac.papers.map((p) => p.semester))).sort((a, b) => a - b);
    for (const sem of sems) {
      const semPapers = ac.papers.filter((p) => p.semester === sem);
      const selectedInSem = semPapers.filter((p) => p.selected !== false);
      const semFeeDue = computeSupplementaryFeeDue(selectedInSem, notification.feeSchedule).totalFee;
      const key = `${ac.studentId}|Supplementary|${sem}`;
      const existing = existingByKey.get(key);
      const regId = existing ? String(existing.id) : `reg_${crypto.randomUUID()}`;
      targetRegs.push({
        regId,
        studentId: ac.studentId,
        rollNo: ac.regNo,
        kind: 'Supplementary',
        semester: sem,
        papersJson: JSON.stringify(semPapers),
        feeDue: semFeeDue,
        currentStatus: existing ? String(existing.status || 'Eligible') : 'Eligible',
      });
    }
  }

  const targetByRegId = new Map<string, PlannedTargetReg>();
  for (const tr of targetRegs) {
    targetByRegId.set(tr.regId, tr);
  }

  // Prune any obsolete non-protected registration rows (e.g., from edited semesters or cleared arrears) that hold 0 active allocations
  const staleDeleteSet = new Set<string>(staleZeroDeleteIds);
  for (const er of existingRegRows) {
    const erId = String(er.id);
    if (targetByRegId.has(erId) || staleDeleteSet.has(erId)) continue;
    if (protectedStudentIds.has(String(er.student_id))) continue;
    if (String(er.status || '') === 'Withdrawn') continue;
    const allocCnt = db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE registration_id = ? AND status = 'active'",
      )
      .get(erId) as unknown as { cnt: number };
    if (Number(allocCnt?.cnt || 0) === 0) {
      staleZeroDeleteIds.push(erId);
      staleDeleteSet.add(erId);
    }
  }

  const ackConflictStudentMap = new Map<string, string>();
  for (const er of existingRegRows) {
    const stuId = String(er.student_id);
    if (!protectedStudentIds.has(stuId)) continue;
    const computedTarget = targetByRegId.get(String(er.id));
    if (!computedTarget) {
      ackConflictStudentMap.set(
        stuId,
        `Registration (${String(er.kind)} Sem ${Number(er.semester) || 0}) is no longer eligible under current rules while acknowledgement is Issued.`,
      );
      continue;
    }
    const storedDue = Number(er.fee_due) || 0;
    if (Math.abs(storedDue - computedTarget.feeDue) > 0.01) {
      ackConflictStudentMap.set(
        stuId,
        `Fee due changed (₹${storedDue} -> ₹${computedTarget.feeDue}) while acknowledgement is Issued.`,
      );
    } else if (String(er.papers_snapshot_json || '') !== computedTarget.papersJson) {
      ackConflictStudentMap.set(
        stuId,
        `Paper list changed while acknowledgement is Issued.`,
      );
    }
  }

  // Load all active allocations in this notification + fee details
  const activeAllocRows = db
    .prepare(
      `SELECT efa.*, ef.receipt_id, ef.receipt_no, ef.receipt_date, ef.student_name, ef.roll_no AS fee_roll_no,
              ef.fee_head, ef.fee_type, ef.amount AS fee_amount, ef.classification AS fee_classification,
              ef.semester_hint
       FROM exam_fee_allocations efa
       INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
       WHERE efa.notification_id = ? AND efa.status = 'active' AND ef.deleted_at IS NULL
       ORDER BY ef.receipt_date ASC, efa.created_at ASC, efa.id ASC`,
    )
    .all(notification.id) as unknown as Array<Record<string, unknown>>;

  // Total allocated per fee across OTHER active non-deleted notifications
  const otherUsedRows = db
    .prepare(
      `SELECT efa.exam_fee_id, COALESCE(SUM(efa.allocated_amount), 0) AS used_amount
       FROM exam_fee_allocations efa
       INNER JOIN exam_notifications en ON en.id = efa.notification_id
       INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
       WHERE efa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL AND efa.notification_id != ?
       GROUP BY efa.exam_fee_id`,
    )
    .all(notification.id) as unknown as Array<{ exam_fee_id: string; used_amount: number }>;
  const usedOtherNotifsByFee = new Map<string, number>();
  for (const r of otherUsedRows) {
    usedOtherNotifsByFee.set(String(r.exam_fee_id), Number(r.used_amount) || 0);
  }

  const unlinks: PlannedUnlinkOp[] = [];
  const trims: PlannedTrimOp[] = [];
  const additions: PlannedAddOp[] = [];
  const flagUpdates: PlannedFlagUpdateOp[] = [];
  const outOfWindowStudentSet = new Set<string>();
  const issuedAckConflicts: ReconcileIssuedAckConflict[] = [];
  const affectedReceipts: ReconcileAffectedReceiptItem[] = [];

  const openWindows = getAllExamNotifications('active')
    .filter((n) => n.status === 'open')
    .map((n) => computeNotificationPaymentWindow(n))
    .filter((w) => w.isConfigured);

  const studentLookup = new Map<string, StudentRecord>();
  for (const s of inputs.students) {
    studentLookup.set(s.id, s);
  }

  const protectedIssuedAckStudents: NonNullable<ReconcilePreviewResult['protectedIssuedAckStudents']> = [];
  for (const [stuId, ack] of activeByStudent.entries()) {
    const stu = studentLookup.get(stuId);
    const displayRoll = stu?.regNo || ack.rollNo || stu?.admissionNo || stuId;
    protectedIssuedAckStudents.push({
      studentId: stuId,
      rollNo: redactAadhaarInString(displayRoll),
      fullName: stu?.fullName || '',
      acknowledgementNo: ack.acknowledgementNo || '',
    });
  }
  protectedIssuedAckStudents.sort((a, b) =>
    a.rollNo.localeCompare(b.rollNo, undefined, { numeric: true }),
  );

  // Group allocations by registration to check manual + protected Issued-ack allocations
  const allocsByRegId = new Map<string, Array<Record<string, unknown>>>();
  const simPaidByReg = new Map<string, number>();
  const currentPaidByReg = new Map<string, number>();
  const pairAmountAfter = new Map<string, number>();

  for (const a of activeAllocRows) {
    const regId = String(a.registration_id);
    const amt = Number(a.allocated_amount) || 0;
    currentPaidByReg.set(regId, Number(((currentPaidByReg.get(regId) || 0) + amt).toFixed(2)));
    pairAmountAfter.set(`${String(a.exam_fee_id)}|${regId}`, amt);
    const list = allocsByRegId.get(regId) || [];
    list.push(a);
    allocsByRegId.set(regId, list);
  }

  // Track cumulative fee_id usage inside this notification
  const usedThisNotifByFee = new Map<string, number>();
  const keptPairTotals = new Map<string, number>();
  const manualPaidPaiseByReg = new Map<string, number>();
  const validAutoByStuKind = new Map<string, Array<Record<string, unknown>>>();
  const willReRunSolver = notification.status === 'open' && paymentWindow.isConfigured;

  for (const [regId, regAllocs] of allocsByRegId.entries()) {
    const targetReg = targetByRegId.get(regId);
    const isProtectedStudent =
      (targetReg && protectedStudentIds.has(targetReg.studentId)) ||
      regAllocs.some((a) => protectedStudentIds.has(String(a.student_id)));

    // Reserve manual allocations first
    let paidAccum = 0;
    let manualPaise = 0;
    for (const a of regAllocs) {
      if (String(a.match_mode || 'auto') === 'manual') {
        const amt = Number(a.allocated_amount) || 0;
        paidAccum = Number((paidAccum + amt).toFixed(2));
        manualPaise += toPaise(amt);
        const fId = String(a.exam_fee_id);
        usedThisNotifByFee.set(fId, Number(((usedThisNotifByFee.get(fId) || 0) + amt).toFixed(2)));
        keptPairTotals.set(`${fId}|${regId}`, amt);
      }
    }
    if (manualPaise > 0) {
      manualPaidPaiseByReg.set(regId, manualPaise);
    }

    for (const a of regAllocs) {
      if (String(a.match_mode || 'auto') === 'manual') continue;
      const allocId = String(a.id);
      const feeId = String(a.exam_fee_id);
      const stuId = String(a.student_id);
      const receiptDate = String(a.receipt_date || '');
      const receiptNo = String(a.receipt_no || '');
      const rollNo = String(targetReg?.rollNo || a.fee_roll_no || '');
      const stuName = studentLookup.get(stuId)?.fullName || String(a.student_name || '');
      const currentAmt = Number(a.allocated_amount) || 0;
      const allocKind: 'Regular' | 'Supplementary' =
        String(a.kind) === 'Supplementary' ? 'Supplementary' : 'Regular';
      const allocSem = Number(a.semester) || 0;

      const expectedReceiptKind = resolveReceiptAllocationKind(a.fee_head, a.fee_type);

      let invalidReason = '';
      if (String(a.fee_classification || '') === 'Ignored') {
        invalidReason = 'Receipt is marked Ignored';
      } else if (expectedReceiptKind === 'Revaluation') {
        invalidReason = `Receipt fee type (${String(a.fee_type || a.fee_head)}) belongs to Revaluation`;
      } else if (!paymentWindow.isConfigured) {
        invalidReason = 'Notification Apply From payment window is not configured';
      } else if (!isDateInPaymentWindow(receiptDate, paymentWindow)) {
        invalidReason = `Receipt date ${receiptDate || 'missing'} is outside Payment Window (${paymentWindow.applyFrom} to ${paymentWindow.endDate})`;
      } else if (!targetReg) {
        invalidReason = 'Registration component is no longer eligible in this notification';
      } else if (targetReg.currentStatus === 'Withdrawn' || targetReg.currentStatus === 'Exempt') {
        invalidReason = `Registration component is marked ${targetReg.currentStatus}`;
      } else if (expectedReceiptKind !== targetReg.kind) {
        invalidReason = `Receipt fee head (${String(a.fee_head)}) does not match ${targetReg.kind}`;
      }

      if (invalidReason) {
        if (isProtectedStudent) {
          const ack = activeByStudent.get(stuId);
          issuedAckConflicts.push({
            studentId: stuId,
            rollNo,
            fullName: stuName,
            acknowledgementNo: ack?.acknowledgementNo || '',
            allocationId: allocId,
            receiptNo,
            receiptDate,
            allocatedAmount: currentAmt,
            reason: invalidReason,
          });
          if (!ackConflictStudentMap.has(stuId)) {
            ackConflictStudentMap.set(stuId, `${receiptNo || feeId}: ${invalidReason}`);
          }
          paidAccum = Number((paidAccum + currentAmt).toFixed(2));
          usedThisNotifByFee.set(
            feeId,
            Number(((usedThisNotifByFee.get(feeId) || 0) + currentAmt).toFixed(2)),
          );
          keptPairTotals.set(`${feeId}|${regId}`, currentAmt);
        } else {
          outOfWindowStudentSet.add(stuId);
          unlinks.push({
            allocationId: allocId,
            examFeeId: feeId,
            registrationId: regId,
            notificationId: notification.id,
            studentId: stuId,
            kind: allocKind,
            semester: allocSem,
            previousAmount: currentAmt,
            matchMode: String(a.match_mode || 'auto'),
            allocatedBy: String(a.allocated_by || 'system'),
            notes: String(a.notes || ''),
            reason: invalidReason,
            isReallocation: false,
            previousNeedsConfirmation: Number(a.needs_confirmation) === 1,
            previousConfirmationReason: String(a.confirmation_reason || ''),
            previousConfirmedBy: String(a.confirmed_by || ''),
            previousConfirmedAt: String(a.confirmed_at || ''),
          });
          pairAmountAfter.delete(`${feeId}|${regId}`);
        }
        continue;
      }

      if (isProtectedStudent) {
        const feeDue = targetReg!.feeDue;
        const need = Math.max(0, Number((feeDue - paidAccum).toFixed(2)));
        if (need <= 0.009) {
          const excessReason = `Fee due (₹${feeDue}) is already covered by earlier receipt(s) or manual allocation`;
          const ack = activeByStudent.get(stuId);
          issuedAckConflicts.push({
            studentId: stuId,
            rollNo,
            fullName: stuName,
            acknowledgementNo: ack?.acknowledgementNo || '',
            allocationId: allocId,
            receiptNo,
            receiptDate,
            allocatedAmount: currentAmt,
            reason: excessReason,
          });
          if (!ackConflictStudentMap.has(stuId)) {
            ackConflictStudentMap.set(stuId, `${receiptNo || feeId}: ${excessReason}`);
          }
        } else if (currentAmt > need + 0.009) {
          const trimReason = `Allocated amount (₹${currentAmt}) exceeds remaining fee due (₹${need})`;
          const ack = activeByStudent.get(stuId);
          issuedAckConflicts.push({
            studentId: stuId,
            rollNo,
            fullName: stuName,
            acknowledgementNo: ack?.acknowledgementNo || '',
            allocationId: allocId,
            receiptNo,
            receiptDate,
            allocatedAmount: currentAmt,
            reason: trimReason,
          });
          if (!ackConflictStudentMap.has(stuId)) {
            ackConflictStudentMap.set(stuId, `${receiptNo || feeId}: ${trimReason}`);
          }
        }
        paidAccum = Number((paidAccum + currentAmt).toFixed(2));
        usedThisNotifByFee.set(
          feeId,
          Number(((usedThisNotifByFee.get(feeId) || 0) + currentAmt).toFixed(2)),
        );
        keptPairTotals.set(`${feeId}|${regId}`, currentAmt);
        continue;
      }

      if (willReRunSolver) {
        // Queue for exact-fit global solver evaluation per (studentId, kind)
        const skKey = `${stuId}|${targetReg!.kind}`;
        const list = validAutoByStuKind.get(skKey) || [];
        list.push(a);
        validAutoByStuKind.set(skKey, list);
      } else {
        // Non-open notification keeps existing valid auto rows capped at feeDue
        const feeDue = targetReg!.feeDue;
        const need = Math.max(0, Number((feeDue - paidAccum).toFixed(2)));
        if (need <= 0.009) {
          outOfWindowStudentSet.add(stuId);
          unlinks.push({
            allocationId: allocId,
            examFeeId: feeId,
            registrationId: regId,
            notificationId: notification.id,
            studentId: stuId,
            kind: allocKind,
            semester: allocSem,
            previousAmount: currentAmt,
            matchMode: String(a.match_mode || 'auto'),
            allocatedBy: String(a.allocated_by || 'system'),
            notes: String(a.notes || ''),
            reason: `Fee due (₹${feeDue}) is already covered by earlier receipt(s) or manual allocation`,
            isReallocation: false,
            previousNeedsConfirmation: Number(a.needs_confirmation) === 1,
            previousConfirmationReason: String(a.confirmation_reason || ''),
            previousConfirmedBy: String(a.confirmed_by || ''),
            previousConfirmedAt: String(a.confirmed_at || ''),
          });
          pairAmountAfter.delete(`${feeId}|${regId}`);
        } else if (currentAmt > need + 0.009) {
          outOfWindowStudentSet.add(stuId);
          trims.push({
            allocationId: allocId,
            examFeeId: feeId,
            registrationId: regId,
            studentId: stuId,
            kind: allocKind,
            semester: allocSem,
            previousAmount: currentAmt,
            nextAmount: need,
            reason: `Allocated amount (₹${currentAmt}) exceeds remaining fee due (₹${need})`,
            isReallocation: false,
          });
          paidAccum = Number((paidAccum + need).toFixed(2));
          usedThisNotifByFee.set(
            feeId,
            Number(((usedThisNotifByFee.get(feeId) || 0) + need).toFixed(2)),
          );
          pairAmountAfter.set(`${feeId}|${regId}`, need);
          keptPairTotals.set(`${feeId}|${regId}`, need);
        } else {
          paidAccum = Number((paidAccum + currentAmt).toFixed(2));
          usedThisNotifByFee.set(
            feeId,
            Number(((usedThisNotifByFee.get(feeId) || 0) + currentAmt).toFixed(2)),
          );
          keptPairTotals.set(`${feeId}|${regId}`, currentAmt);
        }
      }
    }

    simPaidByReg.set(regId, paidAccum);
  }

  for (const tr of targetRegs) {
    if (!simPaidByReg.has(tr.regId)) {
      simPaidByReg.set(tr.regId, 0);
    }
  }

  // Simulate exact-fit whole-component solver when notification is open and payment window configured
  if (willReRunSolver) {
    // Only blocks re-auto-matching pairs manually unlinked by staff (cleanup_batch_id = '')
    const manualUnlinkedPairRows = db
      .prepare(
        `SELECT exam_fee_id, registration_id
         FROM exam_fee_allocations
         WHERE notification_id = ? AND status = 'unlinked' AND COALESCE(cleanup_batch_id, '') = ''`,
      )
      .all(notification.id) as unknown as Array<{
      exam_fee_id: string;
      registration_id: string;
    }>;
    const manualUnlinkedPairKeys = new Set<string>(
      manualUnlinkedPairRows.map((u) => `${u.exam_fee_id}|${u.registration_id}`),
    );

    const activeStudentSet = new Set<string>();
    const stuIdByRoll = new Map<string, string>();
    for (const st of inputs.students) {
      if (st.deleted || st.status === 'Discontinued' || st.transferStatus === 'Transferred Out') {
        continue;
      }
      activeStudentSet.add(st.id);
      const cr = cleanRollMatch(st.regNo);
      if (cr) stuIdByRoll.set(cr, st.id);
    }

    const regsByStuAndKind = new Map<string, PlannedTargetReg[]>();
    for (const tr of targetRegs) {
      if (tr.currentStatus === 'Withdrawn' || tr.currentStatus === 'Exempt') continue;
      if (protectedStudentIds.has(tr.studentId)) continue;
      const listKey = `${tr.studentId}|${tr.kind}`;
      const list = regsByStuAndKind.get(listKey) || [];
      list.push(tr);
      regsByStuAndKind.set(listKey, list);
    }
    for (const list of regsByStuAndKind.values()) {
      list.sort((a, b) => a.semester - b.semester);
    }

    const feeRows = db
      .prepare(
        `SELECT id, receipt_id, receipt_no, receipt_date, student_name, roll_no,
                fee_head, fee_type, amount, matched_student_id, classification, capture,
                received_at, synced_at, created_at, semester_hint
         FROM exam_fees
         WHERE deleted_at IS NULL AND classification != 'Ignored' AND fee_type != 'Revaluation'
         ORDER BY receipt_date ASC, created_at ASC, id ASC`,
      )
      .all() as unknown as Array<Record<string, unknown>>;

    const receiptsByStuKind = new Map<string, SolverReceiptInput[]>();
    for (const fee of feeRows) {
      const feeId = String(fee.id);
      const receiptDate = String(fee.receipt_date || '');
      if (!isDateInPaymentWindow(receiptDate, paymentWindow)) continue;

      const matchedStuId = String(fee.matched_student_id || '');
      const stuId =
        (matchedStuId && activeStudentSet.has(matchedStuId) ? matchedStuId : undefined) ||
        stuIdByRoll.get(cleanRollMatch(fee.roll_no));
      if (!stuId) continue;
      if (protectedStudentIds.has(stuId)) continue;

      const feeKind = resolveReceiptAllocationKind(fee.fee_head, fee.fee_type);
      if (feeKind === 'Revaluation') continue;

      const totalPaise = toPaise(Number(fee.amount) || 0);
      const usedOutsideAutoPaise = toPaise(
        (usedOtherNotifsByFee.get(feeId) || 0) + (usedThisNotifByFee.get(feeId) || 0),
      );
      const availPaise = Math.max(0, totalPaise - usedOutsideAutoPaise);
      if (availPaise <= 0) continue;

      const rawHint =
        fee.semester_hint !== null && fee.semester_hint !== undefined
          ? Number(fee.semester_hint)
          : NaN;
      const semesterHint = Number.isInteger(rawHint) && rawHint > 0 ? rawHint : null;

      const skKey = `${stuId}|${feeKind}`;
      const list = receiptsByStuKind.get(skKey) || [];
      list.push({
        examFeeId: feeId,
        receiptNo: String(fee.receipt_no || ''),
        receiptDate,
        createdAt: String(fee.created_at || ''),
        availablePaise: availPaise,
        semesterHint,
      });
      receiptsByStuKind.set(skKey, list);
    }

    const allStuKindKeys = new Set<string>([
      ...receiptsByStuKind.keys(),
      ...validAutoByStuKind.keys(),
    ]);

    for (const skKey of allStuKindKeys) {
      const [stuId, kindStr] = skKey.split('|');
      const kind: AllocationFeeKind = kindStr === 'Supplementary' ? 'Supplementary' : 'Regular';
      const existingAutoRows = validAutoByStuKind.get(skKey) || [];
      const targetComps = regsByStuAndKind.get(skKey) || [];
      const candidateReceipts = receiptsByStuKind.get(skKey) || [];

      const solverComps: SolverComponentInput[] = targetComps
        .map((tr) => {
          const manualPaise = manualPaidPaiseByReg.get(tr.regId) || 0;
          const needPaise = Math.max(0, toPaise(tr.feeDue) - manualPaise);
          return {
            registrationId: tr.regId,
            kind,
            semester: tr.semester,
            needPaise,
          };
        })
        .filter((c) => c.needPaise > 0);

      const solved = solveStudentKindAllocations({
        components: solverComps,
        receipts: candidateReceipts,
        manualUnlinkedKeys: manualUnlinkedPairKeys,
      });

      const existingByPair = new Map<string, Record<string, unknown>>();
      for (const ea of existingAutoRows) {
        existingByPair.set(`${String(ea.exam_fee_id)}|${String(ea.registration_id)}`, ea);
      }

      const desiredByPair = new Map<string, (typeof solved.allocations)[number]>();
      for (const s of solved.allocations) {
        desiredByPair.set(`${s.examFeeId}|${s.registrationId}`, s);
      }

      // Unlink auto rows no longer in desired solution (reallocation / surplus freed)
      for (const [pairKey, ea] of existingByPair.entries()) {
        if (desiredByPair.has(pairKey)) continue;
        const prevAmt = Number(ea.allocated_amount) || 0;
        unlinks.push({
          allocationId: String(ea.id),
          examFeeId: String(ea.exam_fee_id),
          registrationId: String(ea.registration_id),
          notificationId: notification.id,
          studentId: stuId,
          kind,
          semester: Number(ea.semester) || 0,
          previousAmount: prevAmt,
          matchMode: 'auto',
          allocatedBy: String(ea.allocated_by || 'system'),
          notes: String(ea.notes || ''),
          reason: 'Reallocated by exact-fit payment solver',
          isReallocation: true,
          previousNeedsConfirmation: Number(ea.needs_confirmation) === 1,
          previousConfirmationReason: String(ea.confirmation_reason || ''),
          previousConfirmedBy: String(ea.confirmed_by || ''),
          previousConfirmedAt: String(ea.confirmed_at || ''),
        });
        pairAmountAfter.delete(pairKey);
      }

      // Apply desired pairs (keep, trim, flag-update, or add)
      for (const [pairKey, s] of desiredByPair.entries()) {
        const ea = existingByPair.get(pairKey);
        const prevPaise = ea ? toPaise(Number(ea.allocated_amount) || 0) : 0;
        const prevAmt = ea ? Number(ea.allocated_amount) || 0 : 0;
        const prevConfirmedAt = ea ? String(ea.confirmed_at || '').trim() : '';
        const prevNeedsConf = ea ? Number(ea.needs_confirmation) === 1 : false;
        const prevConfReason = ea ? String(ea.confirmation_reason || '') : '';

        // Preserve explicit staff confirmation if allocated amount matches
        const nextNeedsConf =
          ea && prevConfirmedAt !== '' && prevPaise === s.allocatedPaise
            ? false
            : s.needsConfirmation;
        const nextConfReason = nextNeedsConf ? s.confirmationReason : '';

        const curPaidReg = simPaidByReg.get(s.registrationId) || 0;
        simPaidByReg.set(
          s.registrationId,
          Number((curPaidReg + s.allocatedAmount).toFixed(2)),
        );
        usedThisNotifByFee.set(
          s.examFeeId,
          Number(((usedThisNotifByFee.get(s.examFeeId) || 0) + s.allocatedAmount).toFixed(2)),
        );
        keptPairTotals.set(pairKey, s.allocatedAmount);
        pairAmountAfter.set(pairKey, s.allocatedAmount);

        if (ea) {
          if (s.allocatedPaise < prevPaise) {
            trims.push({
              allocationId: String(ea.id),
              examFeeId: s.examFeeId,
              registrationId: s.registrationId,
              studentId: stuId,
              kind,
              semester: s.semester,
              previousAmount: prevAmt,
              nextAmount: s.allocatedAmount,
              reason: 'Reallocated by exact-fit payment solver',
              isReallocation: true,
              needsConfirmation: nextNeedsConf,
              confirmationReason: nextConfReason,
              previousNeedsConfirmation: prevNeedsConf,
              previousConfirmationReason: prevConfReason,
            });
          } else if (s.allocatedPaise > prevPaise) {
            const addedAmt = fromPaise(s.allocatedPaise - prevPaise);
            additions.push({
              examFeeId: s.examFeeId,
              registrationId: s.registrationId,
              notificationId: notification.id,
              studentId: stuId,
              kind,
              semester: s.semester,
              addedAmount: addedAmt,
              existedBefore: true,
              existingAllocId: String(ea.id),
              previousPairAmount: prevAmt,
              reason: s.notes,
              needsConfirmation: nextNeedsConf,
              confirmationReason: nextConfReason,
              previousNeedsConfirmation: prevNeedsConf,
              previousConfirmationReason: prevConfReason,
            });
          } else if (prevNeedsConf !== nextNeedsConf || prevConfReason !== nextConfReason) {
            flagUpdates.push({
              allocationId: String(ea.id),
              examFeeId: s.examFeeId,
              registrationId: s.registrationId,
              studentId: stuId,
              previousNeedsConfirmation: prevNeedsConf,
              previousConfirmationReason: prevConfReason,
              nextNeedsConfirmation: nextNeedsConf,
              nextConfirmationReason: nextConfReason,
            });
          }
        } else {
          additions.push({
            examFeeId: s.examFeeId,
            registrationId: s.registrationId,
            notificationId: notification.id,
            studentId: stuId,
            kind,
            semester: s.semester,
            addedAmount: s.allocatedAmount,
            existedBefore: false,
            existingAllocId: '',
            previousPairAmount: 0,
            reason: s.notes,
            needsConfirmation: nextNeedsConf,
            confirmationReason: nextConfReason,
          });
        }
      }
    }
  }

  // Build affectedReceipts & receiptsBecomingHistorical
  const feeMetaMap = new Map<string, Record<string, unknown>>();
  const touchedFeeIds = new Set<string>([
    ...unlinks.map((u) => u.examFeeId),
    ...trims.map((t) => t.examFeeId),
    ...additions.map((a) => a.examFeeId),
  ]);
  if (touchedFeeIds.size > 0) {
    const allFeeRows = db
      .prepare(
        `SELECT id, receipt_id, receipt_no, receipt_date, student_name, roll_no,
                amount, capture, received_at, synced_at, created_at, classification
         FROM exam_fees
         WHERE deleted_at IS NULL`,
      )
      .all() as unknown as Array<Record<string, unknown>>;
    for (const fr of allFeeRows) {
      feeMetaMap.set(String(fr.id), fr);
    }
  }

  const nextClassificationForFee = (feeId: string): string => {
    const fr = feeMetaMap.get(feeId);
    if (!fr) return 'Historical';
    const nextUsed = Number(
      ((usedOtherNotifsByFee.get(feeId) || 0) + (usedThisNotifByFee.get(feeId) || 0)).toFixed(2),
    );
    return classifyExamFeeReceipt({
      receiptDate: String(fr.receipt_date || ''),
      capture: String(fr.capture || 'live') as ExamFeeCaptureMode,
      receivedAt: String(fr.received_at || fr.synced_at || fr.created_at || ''),
      allocatedAmount: nextUsed,
      totalAmount: Number(fr.amount) || 0,
      explicitClassification: String(fr.classification || ''),
      openWindows,
    }).classification;
  };

  const historicalBecameSet = new Set<string>();
  const regMapAll = new Map<string, PlannedTargetReg>(targetByRegId);

  for (const u of unlinks) {
    const fr = feeMetaMap.get(u.examFeeId);
    const nextCls = nextClassificationForFee(u.examFeeId);
    if (nextCls === 'Historical' && String(fr?.classification || '') !== 'Historical') {
      historicalBecameSet.add(u.examFeeId);
    }
    affectedReceipts.push({
      allocationId: u.allocationId,
      examFeeId: u.examFeeId,
      receiptId: String(fr?.receipt_id || ''),
      receiptNo: String(fr?.receipt_no || ''),
      receiptDate: String(fr?.receipt_date || ''),
      rollNo: redactAadhaarInString(String(fr?.roll_no || regMapAll.get(u.registrationId)?.rollNo || '')),
      studentName:
        studentLookup.get(u.studentId)?.fullName || String(fr?.student_name || ''),
      kind: u.kind,
      semester: u.semester,
      currentAllocatedAmount: u.previousAmount,
      nextAllocatedAmount: 0,
      action: 'unlink',
      nextClassification: nextCls,
      reason: u.reason,
    });
  }

  for (const t of trims) {
    const fr = feeMetaMap.get(t.examFeeId);
    const nextCls = nextClassificationForFee(t.examFeeId);
    affectedReceipts.push({
      allocationId: t.allocationId,
      examFeeId: t.examFeeId,
      receiptId: String(fr?.receipt_id || ''),
      receiptNo: String(fr?.receipt_no || ''),
      receiptDate: String(fr?.receipt_date || ''),
      rollNo: redactAadhaarInString(String(fr?.roll_no || regMapAll.get(t.registrationId)?.rollNo || '')),
      studentName:
        studentLookup.get(t.studentId)?.fullName || String(fr?.student_name || ''),
      kind: t.kind,
      semester: t.semester,
      currentAllocatedAmount: t.previousAmount,
      nextAllocatedAmount: t.nextAmount,
      action: 'trim',
      nextClassification: nextCls,
      reason: t.reason,
    });
  }

  for (const add of additions) {
    const fr = feeMetaMap.get(add.examFeeId);
    const nextCls = nextClassificationForFee(add.examFeeId);
    affectedReceipts.push({
      allocationId: add.existingAllocId || '',
      examFeeId: add.examFeeId,
      receiptId: String(fr?.receipt_id || ''),
      receiptNo: String(fr?.receipt_no || ''),
      receiptDate: String(fr?.receipt_date || ''),
      rollNo: redactAadhaarInString(String(fr?.roll_no || regMapAll.get(add.registrationId)?.rollNo || '')),
      studentName:
        studentLookup.get(add.studentId)?.fullName || String(fr?.student_name || ''),
      kind: add.kind,
      semester: add.semester,
      currentAllocatedAmount: add.previousPairAmount,
      nextAllocatedAmount: Number((add.previousPairAmount + add.addedAmount).toFixed(2)),
      action: 'allocate',
      nextClassification: nextCls,
      reason: add.reason,
    });
  }

  // Compute student-level before/after transitions across all active registrations in this notification
  const stuRegEntries = new Map<
    string,
    {
      rollNo: string;
      fullName: string;
      feeDue: number;
      prevFeePaid: number;
      nextFeePaid: number;
      prevAllPaid: boolean;
      nextAllPaid: boolean;
      hasActiveRegs: boolean;
    }
  >();

  const seenRegIds = new Set<string>();
  const allRegsForStudentEval: Array<{
    regId: string;
    studentId: string;
    rollNo: string;
    feeDue: number;
    currentStatus: string;
    inNextTarget: boolean;
  }> = [];

  for (const tr of targetRegs) {
    seenRegIds.add(tr.regId);
    allRegsForStudentEval.push({
      regId: tr.regId,
      studentId: tr.studentId,
      rollNo: tr.rollNo,
      feeDue: tr.feeDue,
      currentStatus: tr.currentStatus,
      inNextTarget: true,
    });
  }
  for (const er of existingRegRows) {
    const rid = String(er.id);
    if (seenRegIds.has(rid)) continue;
    allRegsForStudentEval.push({
      regId: rid,
      studentId: String(er.student_id),
      rollNo: String(er.roll_no || ''),
      feeDue: Number(er.fee_due) || 0,
      currentStatus: String(er.status || 'Eligible'),
      inNextTarget: false,
    });
  }

  for (const r of allRegsForStudentEval) {
    const stu = studentLookup.get(r.studentId);
    const entry = stuRegEntries.get(r.studentId) || {
      rollNo: stu?.regNo || r.rollNo,
      fullName: stu?.fullName || '',
      feeDue: 0,
      prevFeePaid: 0,
      nextFeePaid: 0,
      prevAllPaid: true,
      nextAllPaid: true,
      hasActiveRegs: false,
    };
    const prevPaid = currentPaidByReg.get(r.regId) || 0;
    const nextPaid = simPaidByReg.get(r.regId) ?? prevPaid;
    entry.prevFeePaid = Number((entry.prevFeePaid + prevPaid).toFixed(2));
    entry.nextFeePaid = Number((entry.nextFeePaid + nextPaid).toFixed(2));

    if (r.currentStatus !== 'Withdrawn' && r.currentStatus !== 'Exempt') {
      entry.hasActiveRegs = true;
      entry.feeDue = Number((entry.feeDue + r.feeDue).toFixed(2));
      const isPrevPaid =
        (r.feeDue > 0 && prevPaid >= r.feeDue) || (r.feeDue === 0 && prevPaid > 0);
      if (!isPrevPaid) entry.prevAllPaid = false;

      if (r.inNextTarget) {
        const isNextPaid =
          (r.feeDue > 0 && nextPaid >= r.feeDue) || (r.feeDue === 0 && nextPaid > 0);
        if (!isNextPaid) entry.nextAllPaid = false;
      }
    }
    stuRegEntries.set(r.studentId, entry);
  }

  const unlinkedReceiptsByStu = new Map<string, string[]>();
  for (const u of unlinks) {
    const rn = String(feeMetaMap.get(u.examFeeId)?.receipt_no || u.examFeeId);
    const list = unlinkedReceiptsByStu.get(u.studentId) || [];
    if (rn && !list.includes(rn)) list.push(rn);
    unlinkedReceiptsByStu.set(u.studentId, list);
  }
  const addedReceiptsByStu = new Map<string, string[]>();
  for (const a of additions) {
    const rn = String(feeMetaMap.get(a.examFeeId)?.receipt_no || a.examFeeId);
    const list = addedReceiptsByStu.get(a.studentId) || [];
    if (rn && !list.includes(rn)) list.push(rn);
    addedReceiptsByStu.set(a.studentId, list);
  }

  const affectedStudents: ReconcileAffectedStudentItem[] = [];
  let studentsPaidToNotPaid = 0;
  let studentsNotPaidToPaid = 0;
  let studentsFeeReduced = 0;

  for (const [stuId, entry] of stuRegEntries.entries()) {
    const isAck = protectedStudentIds.has(stuId);
    const prevStatus: 'Paid' | 'Not Paid' | 'Acknowledged' = isAck
      ? 'Acknowledged'
      : entry.hasActiveRegs && entry.prevAllPaid
        ? 'Paid'
        : 'Not Paid';
    const nextStatus: 'Paid' | 'Not Paid' | 'Acknowledged' = isAck
      ? 'Acknowledged'
      : entry.hasActiveRegs && entry.nextAllPaid
        ? 'Paid'
        : 'Not Paid';

    const paidDiff = Number((entry.nextFeePaid - entry.prevFeePaid).toFixed(2));
    if (Math.abs(paidDiff) > 0.009 || prevStatus !== nextStatus) {
      if (prevStatus === 'Paid' && nextStatus === 'Not Paid') {
        studentsPaidToNotPaid++;
      } else if (prevStatus === 'Not Paid' && nextStatus === 'Paid') {
        studentsNotPaidToPaid++;
      }
      if (paidDiff < -0.009) {
        studentsFeeReduced++;
      }
      affectedStudents.push({
        studentId: stuId,
        rollNo: entry.rollNo,
        fullName: entry.fullName,
        previousFeePaid: entry.prevFeePaid,
        nextFeePaid: entry.nextFeePaid,
        feeDue: entry.feeDue,
        previousStatus: prevStatus,
        nextStatus: nextStatus,
        unlinkedReceipts: unlinkedReceiptsByStu.get(stuId) || [],
        addedReceipts: addedReceiptsByStu.get(stuId) || [],
      });
    }
  }

  affectedStudents.sort(
    (a, b) =>
      a.rollNo.localeCompare(b.rollNo, undefined, { numeric: true }),
  );

  const receiptsBecomingHistorical = historicalBecameSet.size;
  const receiptsAllocatedCount = new Set(additions.map((a) => a.examFeeId)).size;
  const receiptsUnlinkedTotal = unlinks.length;
  const allocationsTrimmedCount = trims.length;
  const hasChanges = unlinks.length > 0 || trims.length > 0 || additions.length > 0;

  const summaryLines: string[] = [];
  if (!hasChanges) {
    summaryLines.push('All allocations are already up to date — 0 changes needed.');
  } else {
    if (receiptsUnlinkedTotal > 0 || receiptsBecomingHistorical > 0) {
      summaryLines.push(
        `${receiptsBecomingHistorical} receipt(s) will become Historical (${receiptsUnlinkedTotal} allocation(s) unlinked).`,
      );
    }
    if (allocationsTrimmedCount > 0) {
      summaryLines.push(
        `${allocationsTrimmedCount} allocation(s) will be trimmed/reallocated to match exact fee due.`,
      );
    }
    if (receiptsAllocatedCount > 0) {
      summaryLines.push(
        `${receiptsAllocatedCount} in-window receipt(s) will be allocated.`,
      );
    }
    if (studentsPaidToNotPaid > 0) {
      summaryLines.push(
        `${studentsPaidToNotPaid} student(s) change from Paid to Not Paid.`,
      );
    }
    if (studentsNotPaidToPaid > 0) {
      summaryLines.push(
        `${studentsNotPaidToPaid} student(s) change from Not Paid to Paid.`,
      );
    }
    if (studentsFeeReduced > 0 && studentsPaidToNotPaid === 0) {
      summaryLines.push(
        `${studentsFeeReduced} student(s) have reduced Fee Paid.`,
      );
    }
  }
  if (issuedAckConflicts.length > 0) {
    summaryLines.push(
      `${issuedAckConflicts.length} allocation conflict(s) skipped to protect Issued Acknowledgements.`,
    );
  }
  if (protectedIssuedAckStudents.length > 0) {
    summaryLines.push(
      `${protectedIssuedAckStudents.length} student(s) with Issued Acknowledgements are protected and unchanged.`,
    );
  }

  return {
    notification,
    paymentWindow,
    targetRegs,
    staleZeroDeleteIds,
    unlinks,
    trims,
    additions,
    flagUpdates,
    protectedStudentIds,
    ackConflictStudentMap,
    outOfWindowStudentSet,
    preview: {
      notificationId: notification.id,
      notificationTitle: notification.title,
      applyFrom: notification.applyFrom || '',
      windowEndDate: paymentWindow.endDate || '',
      isWindowConfigured: paymentWindow.isConfigured,
      hasChanges,
      receiptsBecomingHistorical,
      receiptsAllocatedCount,
      receiptsUnlinkedTotal,
      allocationsTrimmedCount,
      studentsPaidToNotPaid,
      studentsNotPaidToPaid,
      studentsFeeReduced,
      issuedAckConflictsCount: issuedAckConflicts.length,
      protectedIssuedAckStudents,
      summaryLines,
      affectedReceipts,
      affectedStudents,
      issuedAckConflicts,
    },
  };
}

function applyPlanOperationsToDb(params: {
  plan: NotificationReconcilePlan;
  actorUsername: string;
  pruneOutOfWindow: boolean;
  cleanupBatchId?: string;
}): ReconcileUndoPayload {
  const { plan, actorUsername, pruneOutOfWindow } = params;
  const nowIso = new Date().toISOString();
  const batchMarker = pruneOutOfWindow ? params.cleanupBatchId || `auto_reeval_${nowIso}` : '';

  const undoPayload: ReconcileUndoPayload = {
    notificationId: plan.notification.id,
    unlinkedAllocations: [],
    trimmedAllocations: [],
    createdAllocations: [],
    updatedFlagAllocations: [],
  };

  runInTransaction(() => {
    const existingRegMap = new Map<string, Record<string, unknown>>();
    const existingRows = db
      .prepare('SELECT * FROM exam_registrations WHERE notification_id = ?')
      .all(plan.notification.id) as unknown as Array<Record<string, unknown>>;
    for (const er of existingRows) {
      existingRegMap.set(String(er.id), er);
    }

    for (const staleId of plan.staleZeroDeleteIds) {
      db.prepare('DELETE FROM exam_registrations WHERE id = ?').run(staleId);
    }

    const upsertReg = db.prepare(`
      INSERT INTO exam_registrations (
        id, notification_id, student_id, roll_no, kind, semester,
        papers_snapshot_json, fee_due, fee_paid, status,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'Eligible', ?, ?)
      ON CONFLICT(notification_id, student_id, kind, semester) DO UPDATE SET
        roll_no = excluded.roll_no,
        papers_snapshot_json = excluded.papers_snapshot_json,
        fee_due = excluded.fee_due,
        updated_at = excluded.updated_at
    `);

    for (const tr of plan.targetRegs) {
      const existing = existingRegMap.get(tr.regId);
      if (existing && plan.protectedStudentIds.has(tr.studentId)) {
        continue;
      }
      if (
        existing &&
        String(existing.roll_no || '') === tr.rollNo &&
        String(existing.papers_snapshot_json || '') === tr.papersJson &&
        Math.abs((Number(existing.fee_due) || 0) - tr.feeDue) <= 0.009
      ) {
        continue;
      }
      upsertReg.run(
        tr.regId,
        plan.notification.id,
        tr.studentId,
        tr.rollNo,
        tr.kind,
        tr.semester,
        tr.papersJson,
        tr.feeDue,
        nowIso,
        nowIso,
      );
    }

    // 1. Apply unlinks (out-of-window only when pruneOutOfWindow=true; solver reallocations always)
    const unlinkStmt = db.prepare(
      `UPDATE exam_fee_allocations
       SET status = 'unlinked',
           unlink_reason = ?,
           unlinked_by = ?,
           unlinked_at = ?,
           cleanup_batch_id = ?,
           updated_at = ?
       WHERE id = ? AND status = 'active'`,
    );
    const deleteAutoStmt = db.prepare(
      `DELETE FROM exam_fee_allocations WHERE id = ? AND match_mode = 'auto' AND status = 'active'`,
    );

    for (const u of plan.unlinks) {
      if (pruneOutOfWindow) {
        unlinkStmt.run(
          u.reason,
          actorUsername,
          nowIso,
          batchMarker,
          nowIso,
          u.allocationId,
        );
        undoPayload.unlinkedAllocations.push({
          allocationId: u.allocationId,
          examFeeId: u.examFeeId,
          registrationId: u.registrationId,
          notificationId: u.notificationId,
          studentId: u.studentId,
          kind: u.kind,
          semester: u.semester,
          allocatedAmount: u.previousAmount,
          matchMode: u.matchMode,
          allocatedBy: u.allocatedBy,
          notes: u.notes,
          needsConfirmation: u.previousNeedsConfirmation,
          confirmationReason: u.previousConfirmationReason,
          confirmedBy: u.previousConfirmedBy,
          confirmedAt: u.previousConfirmedAt,
        });
      } else if (u.isReallocation && u.matchMode === 'auto') {
        // Delete superseded auto allocation cleanly so no blank-batch unlinked blocker is created
        deleteAutoStmt.run(u.allocationId);
      }
    }

    // 2. Apply trims (out-of-window when pruneOutOfWindow=true; solver reallocations always)
    const trimStmt = db.prepare(
      `UPDATE exam_fee_allocations
       SET allocated_amount = ?,
           needs_confirmation = ?,
           confirmation_reason = ?,
           confirmed_by = CASE WHEN ? = 1 THEN '' ELSE confirmed_by END,
           confirmed_at = CASE WHEN ? = 1 THEN '' ELSE confirmed_at END,
           updated_at = ?
       WHERE id = ? AND status = 'active'`,
    );
    for (const t of plan.trims) {
      if (!pruneOutOfWindow && !t.isReallocation) continue;
      const nextConf = t.needsConfirmation ? 1 : 0;
      const nextConfReason = t.needsConfirmation ? t.confirmationReason || '' : '';
      trimStmt.run(
        t.nextAmount,
        nextConf,
        nextConfReason,
        nextConf,
        nextConf,
        nowIso,
        t.allocationId,
      );
      if (pruneOutOfWindow) {
        undoPayload.trimmedAllocations.push({
          allocationId: t.allocationId,
          examFeeId: t.examFeeId,
          registrationId: t.registrationId,
          previousAmount: t.previousAmount,
          nextAmount: t.nextAmount,
          previousNeedsConfirmation: t.previousNeedsConfirmation,
          previousConfirmationReason: t.previousConfirmationReason,
          nextNeedsConfirmation: Boolean(nextConf),
          nextConfirmationReason: nextConfReason,
        });
      }
    }

    // 3. Update confirmation flags on unchanged amounts if solver flags shifted
    if (plan.flagUpdates.length > 0) {
      const flagStmt = db.prepare(
        `UPDATE exam_fee_allocations
         SET needs_confirmation = ?, confirmation_reason = ?, updated_at = ?
         WHERE id = ? AND status = 'active' AND match_mode = 'auto'`,
      );
      for (const fu of plan.flagUpdates) {
        flagStmt.run(
          fu.nextNeedsConfirmation ? 1 : 0,
          fu.nextNeedsConfirmation ? fu.nextConfirmationReason : '',
          nowIso,
          fu.allocationId,
        );
        undoPayload.updatedFlagAllocations!.push({
          allocationId: fu.allocationId,
          registrationId: fu.registrationId,
          previousNeedsConfirmation: fu.previousNeedsConfirmation,
          previousConfirmationReason: fu.previousConfirmationReason,
          nextNeedsConfirmation: fu.nextNeedsConfirmation,
          nextConfirmationReason: fu.nextConfirmationReason,
        });
      }
    }

    // 4. Apply in-window additions when open & window configured
    if (plan.notification.status === 'open' && plan.paymentWindow.isConfigured) {
      const insertAlloc = db.prepare(`
        INSERT INTO exam_fee_allocations (
          id, exam_fee_id, registration_id, notification_id, student_id, kind, semester,
          allocated_amount, match_mode, allocated_by, notes, status,
          unlink_reason, unlinked_by, unlinked_at, cleanup_batch_id,
          needs_confirmation, confirmation_reason, confirmed_by, confirmed_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?, ?, 'active', '', '', '', '', ?, ?, '', '', ?, ?)
      `);
      const updExistingAlloc = db.prepare(
        `UPDATE exam_fee_allocations
         SET allocated_amount = ROUND(allocated_amount + ?, 2),
             needs_confirmation = ?,
             confirmation_reason = ?,
             confirmed_by = '',
             confirmed_at = '',
             updated_at = ?
         WHERE id = ? AND status = 'active'`,
      );

      const currentUsedRows = db
        .prepare(
          `SELECT efa.exam_fee_id, COALESCE(SUM(efa.allocated_amount), 0) AS used
           FROM exam_fee_allocations efa
           INNER JOIN exam_notifications en ON en.id = efa.notification_id
           INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
           WHERE efa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL
           GROUP BY efa.exam_fee_id`,
        )
        .all() as unknown as Array<{ exam_fee_id: string; used: number }>;
      const liveUsedByFee = new Map<string, number>();
      for (const r of currentUsedRows) {
        liveUsedByFee.set(String(r.exam_fee_id), Number(r.used) || 0);
      }
      const feeAmountMap = new Map<string, number>();
      const allFeeAmts = db
        .prepare('SELECT id, amount FROM exam_fees WHERE deleted_at IS NULL')
        .all() as unknown as Array<{ id: string; amount: number }>;
      for (const f of allFeeAmts) {
        feeAmountMap.set(String(f.id), Number(f.amount) || 0);
      }
      const livePaidByReg = new Map<string, number>();
      const regPaidRows = db
        .prepare(
          `SELECT efa.registration_id, COALESCE(SUM(efa.allocated_amount), 0) AS paid
           FROM exam_fee_allocations efa
           INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
           WHERE efa.notification_id = ? AND efa.status = 'active' AND ef.deleted_at IS NULL
           GROUP BY efa.registration_id`,
        )
        .all(plan.notification.id) as unknown as Array<{ registration_id: string; paid: number }>;
      for (const rp of regPaidRows) {
        livePaidByReg.set(String(rp.registration_id), Number(rp.paid) || 0);
      }
      const targetDueByReg = new Map<string, number>();
      for (const tr of plan.targetRegs) {
        targetDueByReg.set(tr.regId, tr.feeDue);
      }

      for (const add of plan.additions) {
        const feeTotal = feeAmountMap.get(add.examFeeId) || 0;
        const usedNow = liveUsedByFee.get(add.examFeeId) || 0;
        const feeAvailNow = Math.max(0, Number((feeTotal - usedNow).toFixed(2)));
        const regDue = targetDueByReg.get(add.registrationId) ?? 0;
        const regPaidNow = livePaidByReg.get(add.registrationId) || 0;
        const regNeedNow = Math.max(0, Number((regDue - regPaidNow).toFixed(2)));
        const grantAmt = Math.min(add.addedAmount, feeAvailNow, regNeedNow);
        if (grantAmt <= 0.009) continue;

        const existingPair = db
          .prepare(
            `SELECT id, allocated_amount, needs_confirmation, confirmation_reason
             FROM exam_fee_allocations
             WHERE exam_fee_id = ? AND registration_id = ? AND status = 'active'
             LIMIT 1`,
          )
          .get(add.examFeeId, add.registrationId) as unknown as
          | {
              id: string;
              allocated_amount: number;
              needs_confirmation: number;
              confirmation_reason: string;
            }
          | undefined;

        const nextConf = add.needsConfirmation ? 1 : 0;
        const nextConfReason = add.needsConfirmation ? add.confirmationReason || '' : '';

        let allocId = '';
        let prevAmt = 0;
        if (existingPair) {
          allocId = String(existingPair.id);
          prevAmt = Number(existingPair.allocated_amount) || 0;
          updExistingAlloc.run(grantAmt, nextConf, nextConfReason, nowIso, allocId);
        } else {
          allocId = `alloc_${crypto.randomUUID()}`;
          insertAlloc.run(
            allocId,
            add.examFeeId,
            add.registrationId,
            add.notificationId,
            add.studentId,
            add.kind,
            add.semester,
            grantAmt,
            actorUsername,
            add.reason,
            nextConf,
            nextConfReason,
            nowIso,
            nowIso,
          );
        }

        liveUsedByFee.set(add.examFeeId, Number((usedNow + grantAmt).toFixed(2)));
        livePaidByReg.set(add.registrationId, Number((regPaidNow + grantAmt).toFixed(2)));

        undoPayload.createdAllocations.push({
          allocationId: allocId,
          examFeeId: add.examFeeId,
          registrationId: add.registrationId,
          addedAmount: grantAmt,
          existedBefore: Boolean(existingPair),
          previousAmount: prevAmt,
          previousNeedsConfirmation: existingPair
            ? Number(existingPair.needs_confirmation) === 1
            : false,
          previousConfirmationReason: existingPair
            ? String(existingPair.confirmation_reason || '')
            : '',
          nextNeedsConfirmation: Boolean(nextConf),
          nextConfirmationReason: nextConfReason,
        });
      }
    }

    // Recompute fee_paid and status strictly from active exam_fee_allocations (protecting Issued Acks)
    const { activeByStudent } = loadAcknowledgementsForNotification(plan.notification.id);
    const totalPayRows = db
      .prepare(
        `SELECT er.id AS reg_id, er.student_id, er.kind, er.fee_due, er.status,
                COALESCE(SUM(CASE WHEN efa.status = 'active' AND ef.id IS NOT NULL AND ef.deleted_at IS NULL AND ef.fee_type != 'Revaluation' AND COALESCE(ef.classification, '') != 'Ignored' THEN efa.allocated_amount ELSE 0 END), 0) AS total_paid
         FROM exam_registrations er
         LEFT JOIN exam_fee_allocations efa ON efa.registration_id = er.id
         LEFT JOIN exam_fees ef ON ef.id = efa.exam_fee_id
         WHERE er.notification_id = ?
         GROUP BY er.id`,
      )
      .all(plan.notification.id) as unknown as Array<{
        reg_id: string;
        student_id: string;
        kind: string;
        fee_due: number;
        status: string;
        total_paid: number;
      }>;

    const updStatus = db.prepare(
      'UPDATE exam_registrations SET fee_paid = ?, status = ?, updated_at = ? WHERE id = ?',
    );
    for (const r of totalPayRows) {
      if (activeByStudent.has(r.student_id)) {
        continue;
      }
      const paid = Number((Number(r.total_paid) || 0).toFixed(2));
      const due = Number(r.fee_due) || 0;
      if (r.status === 'Exempt' || r.status === 'Withdrawn') {
        updStatus.run(paid, r.status, nowIso, r.reg_id);
        continue;
      }
      let nextStatus: ExamRegistrationStatus = 'Eligible';
      if (due > 0 && paid >= due) {
        nextStatus = 'Paid';
      } else if (due === 0 && paid > 0) {
        nextStatus = 'Paid';
      } else if (paid > 0) {
        nextStatus = 'Partially Paid';
      }
      updStatus.run(paid, nextStatus, nowIso, r.reg_id);
    }

    if (plan.notification.status === 'open') {
      tryAutoIssueAcknowledgementsForStudents({
        notificationId: plan.notification.id,
      });
    }
  });

  return undoPayload;
}

export function computeReconcilePreview(notificationId: string): ReconcilePreviewResult | null {
  const plan = computeNotificationReconcilePlan(notificationId);
  return plan ? plan.preview : null;
}

export function applyReconcileWithBatch(params: {
  notificationId: string;
  actor: { id: string | null; username: string; role: string };
  reason?: string;
  ipAddress?: string | null;
}): {
  batchId: string | null;
  preview: ReconcilePreviewResult;
  payload: ExamNotificationCandidatesResponse;
} {
  const notif = getExamNotificationById(params.notificationId);
  if (!notif) {
    throw new Error('NOT_FOUND: Exam notification not found.');
  }
  if (notif.status === 'closed') {
    throw new Error(
      'BAD_REQUEST: Notification is closed; its payment allocations are frozen. Re-open it or use an explicit admin adjustment.',
    );
  }

  const plan = computeNotificationReconcilePlan(notif.id)!;
  const cleanReason = safeTruncate(params.reason, 250) || 'Manual Reconcile Fee Receipts run';

  let batchId: string | null = null;
  if (plan.preview.hasChanges || plan.flagUpdates.length > 0) {
    if (plan.preview.hasChanges) {
      batchId = `recbatch_${crypto.randomUUID()}`;
    }
    const undoPayload = applyPlanOperationsToDb({
      plan,
      actorUsername: params.actor.username,
      pruneOutOfWindow: true,
      cleanupBatchId: batchId || undefined,
    });

    if (batchId) {
      const affectedAllocIds = [
        ...undoPayload.unlinkedAllocations.map((u) => u.allocationId),
        ...undoPayload.trimmedAllocations.map((t) => t.allocationId),
        ...undoPayload.createdAllocations.map((c) => c.allocationId),
      ];
      const affectedFeeIds = Array.from(
        new Set([
          ...undoPayload.unlinkedAllocations.map((u) => u.examFeeId),
          ...undoPayload.trimmedAllocations.map((t) => t.examFeeId),
          ...undoPayload.createdAllocations.map((c) => c.examFeeId),
        ]),
      );

      const summaryRecord = {
        reason: cleanReason,
        summaryLines: plan.preview.summaryLines,
        receiptsBecomingHistorical: plan.preview.receiptsBecomingHistorical,
        receiptsAllocatedCount: plan.preview.receiptsAllocatedCount,
        receiptsUnlinkedTotal: plan.preview.receiptsUnlinkedTotal,
        allocationsTrimmedCount: plan.preview.allocationsTrimmedCount,
        studentsPaidToNotPaid: plan.preview.studentsPaidToNotPaid,
        studentsNotPaidToPaid: plan.preview.studentsNotPaidToPaid,
        studentsFeeReduced: plan.preview.studentsFeeReduced,
      };

      db.prepare(
        `INSERT INTO legacy_cleanup_batches (
          id, mode, notification_id, affected_allocation_ids_json, affected_fee_ids_json,
          summary_json, undo_payload_json, created_by, created_at
        ) VALUES (?, 'reconcile_applied', ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        batchId,
        notif.id,
        JSON.stringify(affectedAllocIds),
        JSON.stringify(affectedFeeIds),
        JSON.stringify(summaryRecord),
        JSON.stringify(undoPayload),
        params.actor.username,
        new Date().toISOString(),
      );

      writeAuditLog({
        actorId: params.actor.id,
        actorUsername: params.actor.username,
        actorRole: params.actor.role,
        action: 'EXAM_PAYMENTS_RECONCILED',
        target: notif.id,
        details: `Reconciled receipts for "${notif.title}": ${plan.preview.summaryLines.join(' ')}`,
        after: { batchId, ...summaryRecord },
        reason: cleanReason,
        ipAddress: params.ipAddress ?? null,
      });
    }
  } else {
    syncRegistrationsAndMatchPayments(notif.id, params.actor.username, { pruneOutOfWindow: false });
  }

  refreshExamFeeClassifications();
  const payload = buildNotificationCandidatesPayload(notif, { skipAutoSync: true, forceRefresh: true });
  publishExamLiveEvent({
    type: 'reconcile_applied',
    notificationId: notif.id,
  });
  return {
    batchId,
    preview: plan.preview,
    payload,
  };
}

export function undoReconcileBatch(params: {
  batchId: string;
  reason?: string;
  confirmClosedAdjustment?: boolean;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  batchId: string;
  notificationId: string;
  restoredCount: number;
} {
  const row = db
    .prepare('SELECT * FROM legacy_cleanup_batches WHERE id = ?')
    .get(params.batchId) as unknown as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error('NOT_FOUND: Reconcile batch not found.');
  }
  if (String(row.undone_at || '').trim() !== '') {
    throw new Error('BAD_REQUEST: This reconcile batch has already been undone.');
  }

  const undoPayload = safeJsonParse<ReconcileUndoPayload>(row.undo_payload_json, {
    notificationId: String(row.notification_id || ''),
    unlinkedAllocations: [],
    trimmedAllocations: [],
    createdAllocations: [],
    updatedFlagAllocations: [],
  });
  const notificationId = undoPayload.notificationId || String(row.notification_id || '');
  if (!notificationId) {
    throw new Error('BAD_REQUEST: Reconcile batch has no notification reference.');
  }

  const notif = getExamNotificationById(notificationId);
  if (notif && notif.status === 'closed' && !params.confirmClosedAdjustment) {
    throw new Error(
      'BAD_REQUEST: Notification is closed and allocations are frozen. Re-open it before undoing this reconcile batch.',
    );
  }

  const cleanReason = safeTruncate(params.reason, 250) || 'Undid reconcile batch';
  const nowIso = new Date().toISOString();
  let restoredCount = 0;

  runInTransaction(() => {
    const touchedRegIds = new Set<string>();

    // 1. Revert newly created or topped-up allocations
    for (const c of undoPayload.createdAllocations || []) {
      if (c.existedBefore) {
        db.prepare(
          `UPDATE exam_fee_allocations
           SET allocated_amount = ?,
               needs_confirmation = ?,
               confirmation_reason = ?,
               updated_at = ?
           WHERE id = ? AND status = 'active'`,
        ).run(
          c.previousAmount,
          c.previousNeedsConfirmation ? 1 : 0,
          c.previousConfirmationReason || '',
          nowIso,
          c.allocationId,
        );
      } else {
        db.prepare(
          `UPDATE exam_fee_allocations
           SET status = 'unlinked',
               unlink_reason = ?,
               unlinked_by = ?,
               unlinked_at = ?,
               cleanup_batch_id = ?,
               updated_at = ?
           WHERE id = ? AND status = 'active'`,
        ).run(cleanReason, params.actor.username, nowIso, params.batchId, nowIso, c.allocationId);
      }
      touchedRegIds.add(c.registrationId);
      restoredCount++;
    }

    // 2. Restore trimmed allocations
    for (const t of undoPayload.trimmedAllocations || []) {
      db.prepare(
        `UPDATE exam_fee_allocations
         SET allocated_amount = ?,
             needs_confirmation = ?,
             confirmation_reason = ?,
             updated_at = ?
         WHERE id = ? AND status = 'active'`,
      ).run(
        t.previousAmount,
        t.previousNeedsConfirmation ? 1 : 0,
        t.previousConfirmationReason || '',
        nowIso,
        t.allocationId,
      );
      touchedRegIds.add(t.registrationId);
      restoredCount++;
    }

    // 3. Re-activate unlinked allocations
    for (const u of undoPayload.unlinkedAllocations || []) {
      const conflictActive = db
        .prepare(
          `SELECT id FROM exam_fee_allocations
           WHERE exam_fee_id = ? AND registration_id = ? AND status = 'active' AND id != ?
           LIMIT 1`,
        )
        .get(u.examFeeId, u.registrationId, u.allocationId) as unknown as { id: string } | undefined;
      if (conflictActive) {
        db.prepare(
          `UPDATE exam_fee_allocations
           SET allocated_amount = ROUND(allocated_amount + ?, 2), updated_at = ?
           WHERE id = ?`,
        ).run(u.allocatedAmount, nowIso, conflictActive.id);
      } else {
        db.prepare(
          `UPDATE exam_fee_allocations
           SET status = 'active',
               unlink_reason = '',
               unlinked_by = '',
               unlinked_at = '',
               cleanup_batch_id = '',
               needs_confirmation = ?,
               confirmation_reason = ?,
               confirmed_by = ?,
               confirmed_at = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(
          u.needsConfirmation ? 1 : 0,
          u.confirmationReason || '',
          u.confirmedBy || '',
          u.confirmedAt || '',
          nowIso,
          u.allocationId,
        );
      }
      touchedRegIds.add(u.registrationId);
      restoredCount++;
    }

    // 4. Restore confirmation flags if updated
    for (const fu of undoPayload.updatedFlagAllocations || []) {
      db.prepare(
        `UPDATE exam_fee_allocations
         SET needs_confirmation = ?, confirmation_reason = ?, updated_at = ?
         WHERE id = ? AND status = 'active'`,
      ).run(
        fu.previousNeedsConfirmation ? 1 : 0,
        fu.previousConfirmationReason || '',
        nowIso,
        fu.allocationId,
      );
      touchedRegIds.add(fu.registrationId);
      restoredCount++;
    }

    for (const regId of touchedRegIds) {
      recalculateRegistrationRowStatus(regId, nowIso);
    }

    db.prepare(
      `UPDATE legacy_cleanup_batches
       SET undone_at = ?, undone_by = ?, undo_reason = ?
       WHERE id = ?`,
    ).run(nowIso, params.actor.username, cleanReason, params.batchId);
  });

  refreshExamFeeClassifications();

  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: 'EXAM_PAYMENTS_RECONCILE_UNDONE',
    target: notificationId,
    details: `Undid reconcile batch ${params.batchId} (${restoredCount} allocation change(s) reverted)`,
    after: { batchId: params.batchId, restoredCount },
    reason: cleanReason,
    ipAddress: params.ipAddress ?? null,
  });

  publishExamLiveEvent({
    type: 'reconcile_undone',
    notificationId,
  });

  return {
    batchId: params.batchId,
    notificationId,
    restoredCount,
  };
}

export function getFeeAllocationTargetsForStudent(params: {
  studentId?: string;
  rollNo?: string;
}): FeeAllocationTargetOption[] {
  const cleanRoll = cleanRollMatch(params.rollNo);
  let targetStudentId = safeTruncate(params.studentId, 100);
  if (!targetStudentId && cleanRoll) {
    const stuRows = db
      .prepare('SELECT id, reg_no FROM students WHERE deleted = 0')
      .all() as unknown as Array<{ id: string; reg_no: string }>;
    const match = stuRows.find(
      (s) => cleanRollMatch(s.reg_no) === cleanRoll || cleanRollMatch(s.id) === cleanRoll,
    );
    if (match) targetStudentId = String(match.id);
  }
  if (!targetStudentId) return [];

  const rows = db
    .prepare(
      `SELECT er.id AS registration_id, er.notification_id, er.kind, er.semester,
              er.fee_due, er.status,
              en.title AS notification_title, en.status AS notification_status, en.created_at AS notif_created_at,
              COALESCE((
                SELECT SUM(efa.allocated_amount)
                FROM exam_fee_allocations efa
                INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
                WHERE efa.registration_id = er.id
                  AND efa.status = 'active'
                  AND ef.deleted_at IS NULL
                  AND ef.fee_type != 'Revaluation'
                  AND COALESCE(ef.classification, '') != 'Ignored'
              ), 0) AS active_paid,
              ack.acknowledgement_no AS ack_no, ack.is_partial AS ack_partial
       FROM exam_registrations er
       INNER JOIN exam_notifications en ON en.id = er.notification_id
       LEFT JOIN exam_acknowledgements ack
         ON ack.notification_id = er.notification_id
        AND ack.student_id = er.student_id
        AND ack.status = 'Issued'
       WHERE er.student_id = ? AND en.deleted_at IS NULL AND er.status != 'Withdrawn'
       ORDER BY CASE WHEN en.status = 'open' THEN 0 WHEN en.status = 'draft' THEN 1 ELSE 2 END ASC,
                en.created_at DESC, er.kind ASC, er.semester ASC`,
    )
    .all(targetStudentId) as unknown as Array<Record<string, unknown>>;

  return rows.map((r) => {
    const feeDue = Number(r.fee_due) || 0;
    const feePaid = Number((Number(r.active_paid) || 0).toFixed(2));
    const derivedStatus = deriveComponentStatusFromAllocations({
      storedStatus: String(r.status || 'Eligible'),
      feeDue,
      activePaid: feePaid,
      hasActiveAck: Boolean(r.ack_no),
      isPartialAck: Number(r.ack_partial) === 1,
    });
    return {
      registrationId: String(r.registration_id),
      notificationId: String(r.notification_id),
      notificationTitle: String(r.notification_title || ''),
      notificationStatus: String(r.notification_status || 'draft') as ExamNotificationStatus,
      kind: String(r.kind) === 'Supplementary' ? 'Supplementary' : 'Regular',
      semester: Number(r.semester) || 0,
      feeDue,
      feePaid,
      balance: Math.max(0, Number((feeDue - feePaid).toFixed(2))),
      status: derivedStatus,
      hasIssuedAck: Boolean(r.ack_no),
      isPartialAck: Number(r.ack_partial) === 1,
      acknowledgementNo: String(r.ack_no || ''),
    };
  });
}

export function syncRegistrationsAndMatchPayments(
  notificationId: string,
  actorUsername = 'system',
  opts?: {
    pruneOutOfWindow?: boolean;
    skipClassificationRefresh?: boolean;
    preloadedBase?: PreloadedAcademicBase;
  },
): void {
  const notification = getExamNotificationById(notificationId);
  if (!notification) return;

  // Rule 7: Closing a notification freezes its registrations and payment allocations.
  if (notification.status === 'closed') {
    return;
  }

  let base = opts?.preloadedBase;
  if (!base) {
    const raw = loadAllStudentsAndResults();
    const catalog = getAllPaperCatalog();
    const batchProgress = ensureBatchSemesterProgressSeeded(actorUsername, new Date(), raw);
    base = { ...raw, catalog, batchProgress };
  } else {
    if (!base.catalog) base.catalog = getAllPaperCatalog();
    if (!base.batchProgress) {
      base.batchProgress = ensureBatchSemesterProgressSeeded(actorUsername, new Date(), base);
    }
  }

  syncStudentOptionalChoicesFromNotificationAndResults(notification, actorUsername, base);
  const plan = computeNotificationReconcilePlan(notification.id, base);
  if (!plan) return;

  applyPlanOperationsToDb({
    plan,
    actorUsername,
    pruneOutOfWindow: opts?.pruneOutOfWindow === true,
  });

  if (!opts?.skipClassificationRefresh) {
    refreshExamFeeClassifications();
  }
  invalidateNotificationCandidatesCache(notification.id);
}

function ensureMissingRegistrationsForStudentsInNotification(params: {
  notification: ExamNotificationRecord;
  studentIds: string[];
  actorUsername: string;
}): { validRegKeys: Set<string>; prunedFeeIds: string[] } {
  const { notification, actorUsername } = params;
  const validRegKeys = new Set<string>();
  const prunedFeeIds: string[] = [];
  if (notification.status === 'closed' || notification.deletedAt) {
    return { validRegKeys, prunedFeeIds };
  }
  const cleanIds = Array.from(
    new Set(params.studentIds.map((id) => String(id || '').trim()).filter(Boolean)),
  );
  if (cleanIds.length === 0) return { validRegKeys, prunedFeeIds };

  const stuPlaceholders = cleanIds.map(() => '?').join(', ');
  const stuRows = db
    .prepare(
      `SELECT id, reg_no, admission_no, data_json
       FROM students
       WHERE deleted = 0 AND id IN (${stuPlaceholders})`,
    )
    .all(...cleanIds) as unknown as Array<{
    id: string;
    reg_no: string | null;
    admission_no: string;
    data_json: string;
  }>;
  if (stuRows.length === 0) return { validRegKeys, prunedFeeIds };

  const students: StudentRecord[] = stuRows.map((r) => {
    const parsed = JSON.parse(r.data_json) as StudentRecord;
    return {
      ...parsed,
      regNo: parsed.regNo || String(r.reg_no || ''),
      admissionNo: parsed.admissionNo || String(r.admission_no || ''),
    };
  });

  const regList = Array.from(
    new Set(students.map((s) => String(s.regNo || '').trim()).filter(Boolean)),
  );
  const resSqlParts = [`student_id IN (${stuPlaceholders})`];
  const resArgs: string[] = [...cleanIds];
  if (regList.length > 0) {
    resSqlParts.push(`reg_no IN (${regList.map(() => '?').join(', ')})`);
    resArgs.push(...regList);
  }
  const resRows = db
    .prepare(`SELECT data_json FROM results WHERE ${resSqlParts.join(' OR ')}`)
    .all(...resArgs) as unknown as Array<{ data_json: string }>;
  const results: PaperResultRecord[] = resRows.map(
    (r) => JSON.parse(r.data_json) as PaperResultRecord,
  );

  const readmRows = db
    .prepare(
      `SELECT student_id, reg_no, target_semester, continuing_batch, direction, created_at
       FROM readmission_history
       WHERE student_id IN (${stuPlaceholders})
       ORDER BY created_at DESC`,
    )
    .all(...cleanIds) as unknown as Array<Record<string, unknown>>;
  const readmissionHistory: ReadmissionChainInput[] = readmRows.map((r) => ({
    studentId: String(r.student_id || ''),
    regNo: String(r.reg_no || ''),
    targetSemester:
      r.target_semester !== null && r.target_semester !== undefined
        ? Number(r.target_semester)
        : null,
    continuingBatch: String(r.continuing_batch || ''),
    direction: String(r.direction || ''),
    createdAt: String(r.created_at || ''),
  }));

  const catalog = getAllPaperCatalog();

  let bpRows = db
    .prepare('SELECT * FROM batch_semester_progress')
    .all() as unknown as Array<Record<string, unknown>>;
  const existingCohortKeys = new Set(
    bpRows.map((r) => `${String(r.course_key)}|${String(r.batch)}`),
  );
  const needsSeed =
    bpRows.length === 0 ||
    students.some((s) => {
      const ck = courseKeyOf(s.course, s.regNo);
      const prog = normProgramme(s.course, s.regNo);
      const nb = normalizeBatchLabel(s.batch, prog, s.regNo);
      return Boolean(nb && !existingCohortKeys.has(`${ck}|${nb}`));
    });
  const batchProgress: BatchSemesterProgressRecord[] = needsSeed
    ? ensureBatchSemesterProgressSeeded(actorUsername, new Date())
    : bpRows.map((r) => serializeBatchProgressRow(r));

  const choiceRows = db
    .prepare(`SELECT * FROM student_optional_choices WHERE student_id IN (${stuPlaceholders})`)
    .all(...cleanIds) as unknown as Array<Record<string, unknown>>;
  const optionalChoices: StudentOptionalChoiceRecord[] = choiceRows.map((r) => ({
    id: String(r.id),
    studentId: String(r.student_id),
    rollNo: String(r.roll_no || ''),
    programme: String(r.programme || ''),
    semester: Number(r.semester) || 1,
    optionalGroup: String(r.optional_group || ''),
    paperCode: String(r.paper_code || ''),
    chosenBy: String(r.chosen_by || ''),
    reason: String(r.reason || ''),
    isException: Number(r.is_exception) === 1,
    source: (String(r.source || 'manual') as StudentOptionalChoiceRecord['source']) || 'manual',
    notificationId: String(r.notification_id || ''),
    updatedAt: String(r.updated_at || ''),
  }));

  const overrideRows = db
    .prepare(`SELECT * FROM student_semester_overrides WHERE student_id IN (${stuPlaceholders})`)
    .all(...cleanIds) as unknown as Array<Record<string, unknown>>;
  const semesterOverrides: StudentSemesterOverrideRecord[] = overrideRows.map((r) => ({
    studentId: String(r.student_id),
    overrideSemester: Number(r.override_semester) || 1,
    additionalSemesters: sanitizeSemesterArray(
      safeJsonParse<number[]>(r.additional_semesters_json, []),
      10,
    ),
    reason: String(r.reason || ''),
    updatedBy: String(r.updated_by || ''),
    updatedAt: String(r.updated_at || ''),
  }));

  const adjRows = db
    .prepare(
      `SELECT * FROM student_arrear_adjustments
       WHERE (notification_id = ? OR notification_id = '') AND student_id IN (${stuPlaceholders})`,
    )
    .all(notification.id, ...cleanIds) as unknown as Array<Record<string, unknown>>;
  const arrearAdjustments: StudentArrearAdjustmentRecord[] = adjRows.map((r) => ({
    id: String(r.id),
    notificationId: String(r.notification_id || ''),
    studentId: String(r.student_id),
    semester: Number(r.semester) || 1,
    paperCode: String(r.paper_code || ''),
    paperName: String(r.paper_name || ''),
    action: String(r.action) === 'remove' ? 'remove' : 'add',
    reason: String(r.reason || ''),
    createdBy: String(r.created_by || ''),
    createdAt: String(r.created_at || ''),
  }));

  const selRows = db
    .prepare(
      `SELECT * FROM student_supplementary_selections
       WHERE notification_id = ? AND student_id IN (${stuPlaceholders})`,
    )
    .all(notification.id, ...cleanIds) as unknown as Array<Record<string, unknown>>;
  const supplementarySelections: StudentSupplementarySelectionRecord[] = selRows.map((r) => ({
    id: String(r.id),
    notificationId: String(r.notification_id),
    studentId: String(r.student_id),
    selectedPaperCodes: safeJsonParse<string[]>(r.selected_paper_codes_json, []).map((c) =>
      String(c).toUpperCase(),
    ),
    untickedReasons: safeJsonParse<Record<string, string>>(r.unticked_reasons_json, {}),
    updatedBy: String(r.updated_by || ''),
    reason: String(r.reason || ''),
    updatedAt: String(r.updated_at || ''),
  }));

  const earlierRegistrationPapersByStudent = new Map<
    string,
    Array<{ semester: number; paperCode: string; paperName?: string }>
  >();
  try {
    const prevRegRows = db
      .prepare(
        `SELECT er.student_id, er.semester, er.papers_snapshot_json
         FROM exam_registrations er
         INNER JOIN exam_notifications en ON en.id = er.notification_id
         WHERE er.notification_id != ? AND en.deleted_at IS NULL AND er.student_id IN (${stuPlaceholders})`,
      )
      .all(notification.id, ...cleanIds) as unknown as Array<{
      student_id: string;
      semester: number;
      papers_snapshot_json: string;
    }>;
    for (const row of prevRegRows) {
      const snaps = safeJsonParse<Array<{ semester?: number; paperCode?: string; paperName?: string }>>(
        row.papers_snapshot_json,
        [],
      );
      if (snaps.length === 0) continue;
      const list = earlierRegistrationPapersByStudent.get(row.student_id) || [];
      for (const s of snaps) {
        if (s.paperCode) {
          list.push({
            semester: Number(s.semester || row.semester || 0),
            paperCode: String(s.paperCode),
            paperName: s.paperName ? String(s.paperName) : undefined,
          });
        }
      }
      earlierRegistrationPapersByStudent.set(row.student_id, list);
    }
  } catch {
    // ignore if table empty
  }

  // Sync optional choices for subset students from notification/results before building registrations
  if (Object.keys(notification.optionalPapersByTarget || {}).length > 0 || results.length > 0) {
    syncStudentOptionalChoicesFromNotificationAndResults(
      notification,
      actorUsername,
      {
        students,
        results,
        readmissionHistory,
        catalog,
        batchProgress,
      },
      cleanIds,
    );
    const refreshedChoices = db
      .prepare(`SELECT * FROM student_optional_choices WHERE student_id IN (${stuPlaceholders})`)
      .all(...cleanIds) as unknown as Array<Record<string, unknown>>;
    optionalChoices.length = 0;
    for (const r of refreshedChoices) {
      optionalChoices.push({
        id: String(r.id),
        studentId: String(r.student_id),
        rollNo: String(r.roll_no || ''),
        programme: String(r.programme || ''),
        semester: Number(r.semester) || 1,
        optionalGroup: String(r.optional_group || ''),
        paperCode: String(r.paper_code || ''),
        chosenBy: String(r.chosen_by || ''),
        reason: String(r.reason || ''),
        isException: Number(r.is_exception) === 1,
        source: (String(r.source || 'manual') as StudentOptionalChoiceRecord['source']) || 'manual',
        notificationId: String(r.notification_id || ''),
        updatedAt: String(r.updated_at || ''),
      });
    }
  }

  const computed = buildCandidateListsForNotification({
    notification,
    students,
    results,
    catalog,
    batchProgress,
    optionalChoices,
    semesterOverrides,
    arrearAdjustments,
    supplementarySelections,
    earlierRegistrationPapersByStudent,
  });

  const existingRows = db
    .prepare(
      `SELECT * FROM exam_registrations
       WHERE notification_id = ? AND student_id IN (${stuPlaceholders})`,
    )
    .all(notification.id, ...cleanIds) as unknown as Array<Record<string, unknown>>;
  const existingByKey = new Map<string, Record<string, unknown>>();
  for (const r of existingRows) {
    existingByKey.set(`${String(r.student_id)}|${String(r.kind)}|${Number(r.semester) || 0}`, r);
  }

  const ackRows = db
    .prepare(
      `SELECT DISTINCT student_id FROM exam_acknowledgements
       WHERE notification_id = ? AND status = 'Issued' AND student_id IN (${stuPlaceholders})`,
    )
    .all(notification.id, ...cleanIds) as unknown as Array<{ student_id: string }>;
  const protectedStudentIds = new Set(ackRows.map((a) => String(a.student_id)));

  const nowIso = new Date().toISOString();
  const upsertReg = db.prepare(`
    INSERT INTO exam_registrations (
      id, notification_id, student_id, roll_no, kind, semester,
      papers_snapshot_json, fee_due, fee_paid, status,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'Eligible', ?, ?)
    ON CONFLICT(notification_id, student_id, kind, semester) DO UPDATE SET
      roll_no = excluded.roll_no,
      papers_snapshot_json = excluded.papers_snapshot_json,
      fee_due = excluded.fee_due,
      updated_at = excluded.updated_at
  `);

  for (const rc of computed.regular) {
    const sem = rc.regularSemester || rc.effectiveSemester || 0;
    const key = `${rc.studentId}|Regular|${sem}`;
    validRegKeys.add(key);
    const existing = existingByKey.get(key);
    if (existing && protectedStudentIds.has(rc.studentId)) continue;
    const papersJson = JSON.stringify(rc.papers);
    const feeDue = Number(rc.feeDue ?? 1000);
    if (
      existing &&
      String(existing.roll_no || '') === rc.regNo &&
      String(existing.papers_snapshot_json || '') === papersJson &&
      Math.abs((Number(existing.fee_due) || 0) - feeDue) <= 0.009
    ) {
      continue;
    }
    const regId = existing ? String(existing.id) : `reg_${crypto.randomUUID()}`;
    upsertReg.run(
      regId,
      notification.id,
      rc.studentId,
      rc.regNo,
      'Regular',
      sem,
      papersJson,
      feeDue,
      nowIso,
      nowIso,
    );
  }

  for (const ac of computed.arrears) {
    const staleZero = existingByKey.get(`${ac.studentId}|Supplementary|0`);
    if (staleZero && !protectedStudentIds.has(ac.studentId)) {
      const staleAllocCnt = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE registration_id = ? AND status = 'active'",
        )
        .get(String(staleZero.id)) as unknown as { cnt: number };
      if (Number(staleAllocCnt?.cnt || 0) === 0) {
        db.prepare('DELETE FROM exam_registrations WHERE id = ?').run(String(staleZero.id));
      }
    }
    const sems = Array.from(new Set(ac.papers.map((p) => p.semester))).sort((a, b) => a - b);
    for (const sem of sems) {
      const semPapers = ac.papers.filter((p) => p.semester === sem);
      const selectedInSem = semPapers.filter((p) => p.selected !== false);
      const semFeeDue = computeSupplementaryFeeDue(selectedInSem, notification.feeSchedule).totalFee;
      const key = `${ac.studentId}|Supplementary|${sem}`;
      validRegKeys.add(key);
      const existing = existingByKey.get(key);
      if (existing && protectedStudentIds.has(ac.studentId)) continue;
      const papersJson = JSON.stringify(semPapers);
      if (
        existing &&
        String(existing.roll_no || '') === ac.regNo &&
        String(existing.papers_snapshot_json || '') === papersJson &&
        Math.abs((Number(existing.fee_due) || 0) - semFeeDue) <= 0.009
      ) {
        continue;
      }
      const regId = existing ? String(existing.id) : `reg_${crypto.randomUUID()}`;
      upsertReg.run(
        regId,
        notification.id,
        ac.studentId,
        ac.regNo,
        'Supplementary',
        sem,
        papersJson,
        semFeeDue,
        nowIso,
        nowIso,
      );
    }
  }

  // Prune any obsolete/out-of-scope semester registration rows for these synced students
  // (e.g., if notification semesters or arrear lists changed) unless ack-protected or holding manual allocations
  for (const er of existingRows) {
    const sid = String(er.student_id);
    if (protectedStudentIds.has(sid)) continue;
    if (String(er.status || '') === 'Withdrawn') continue;
    const key = `${sid}|${String(er.kind)}|${Number(er.semester) || 0}`;
    if (validRegKeys.has(key)) continue;
    const erId = String(er.id);
    const activeRows = db
      .prepare(
        `SELECT id, exam_fee_id, match_mode
         FROM exam_fee_allocations
         WHERE registration_id = ? AND status = 'active'`,
      )
      .all(erId) as unknown as Array<{ id: string; exam_fee_id: string; match_mode: string }>;
    if (activeRows.some((a) => String(a.match_mode || 'auto') === 'manual')) {
      continue;
    }
    for (const a of activeRows) {
      db.prepare("DELETE FROM exam_fee_allocations WHERE id = ? AND match_mode = 'auto' AND status = 'active'").run(
        String(a.id),
      );
      prunedFeeIds.push(String(a.exam_fee_id));
    }
    db.prepare('DELETE FROM exam_registrations WHERE id = ?').run(erId);
  }

  return { validRegKeys, prunedFeeIds };
}

function matchFeesFastIntoExistingRegistrations(params: {
  notification: ExamNotificationRecord;
  studentIds: string[];
  actorUsername: string;
  skipAutoIssue?: boolean;
  suppressLiveEvent?: boolean;
}): string[] {
  const {
    notification,
    studentIds,
    actorUsername,
    skipAutoIssue = false,
    suppressLiveEvent = false,
  } = params;
  if (notification.status !== 'open') return [];
  const paymentWindow = computeNotificationPaymentWindow(notification);
  const cleanStudentIds = Array.from(
    new Set(studentIds.map((id) => String(id || '').trim()).filter(Boolean)),
  );
  if (cleanStudentIds.length === 0) return [];

  const stuPlaceholders = cleanStudentIds.map(() => '?').join(', ');
  const touchedFeeIds: string[] = [];

  runInTransaction(() => {
    // Always materialize missing or updated registrations for these students inside the same transaction
    const { validRegKeys, prunedFeeIds } = ensureMissingRegistrationsForStudentsInNotification({
      notification,
      studentIds: cleanStudentIds,
      actorUsername,
    });
    for (const fid of prunedFeeIds) {
      if (!touchedFeeIds.includes(fid)) touchedFeeIds.push(fid);
    }

    if (!paymentWindow.isConfigured) return;

    const ackRows = db
      .prepare(
        `SELECT DISTINCT student_id FROM exam_acknowledgements
         WHERE notification_id = ? AND status = 'Issued' AND student_id IN (${stuPlaceholders})`,
      )
      .all(notification.id, ...cleanStudentIds) as unknown as Array<{ student_id: string }>;
    const protectedSet = new Set(ackRows.map((a) => String(a.student_id)));
    const activeStudentIds = cleanStudentIds.filter((sid) => !protectedSet.has(sid));
    if (activeStudentIds.length === 0) return;

    const actPlaceholders = activeStudentIds.map(() => '?').join(', ');
    const allRegRows = db
      .prepare(
        `SELECT id, student_id, kind, semester, fee_due, status
         FROM exam_registrations
         WHERE notification_id = ?
           AND student_id IN (${actPlaceholders})
           AND status NOT IN ('Withdrawn', 'Exempt')
         ORDER BY semester ASC`,
      )
      .all(notification.id, ...activeStudentIds) as unknown as Array<{
      id: string;
      student_id: string;
      kind: string;
      semester: number;
      fee_due: number;
      status: string;
    }>;
    const regRows = allRegRows.filter((r) => {
      const k: 'Regular' | 'Supplementary' =
        String(r.kind) === 'Supplementary' ? 'Supplementary' : 'Regular';
      return validRegKeys.has(`${String(r.student_id)}|${k}|${Number(r.semester) || 0}`);
    });
    if (regRows.length === 0) return;

    const regById = new Map<string, (typeof regRows)[number]>();
    const regsByStuAndKind = new Map<
      string,
      Array<{ id: string; studentId: string; kind: 'Regular' | 'Supplementary'; semester: number; feeDue: number }>
    >();
    const regIds: string[] = [];
    for (const r of regRows) {
      regById.set(String(r.id), r);
      const kind: 'Regular' | 'Supplementary' =
        String(r.kind) === 'Supplementary' ? 'Supplementary' : 'Regular';
      const listKey = `${String(r.student_id)}|${kind}`;
      const list = regsByStuAndKind.get(listKey) || [];
      list.push({
        id: String(r.id),
        studentId: String(r.student_id),
        kind,
        semester: Number(r.semester) || 0,
        feeDue: Number(r.fee_due) || 0,
      });
      regsByStuAndKind.set(listKey, list);
      regIds.push(String(r.id));
    }

    // Load all currently active allocations for these active students in this notification
    const existingActiveRows = db
      .prepare(
        `SELECT efa.id, efa.exam_fee_id, efa.registration_id, efa.student_id, efa.kind,
                efa.allocated_amount, efa.match_mode, efa.needs_confirmation,
                efa.confirmation_reason, efa.confirmed_at
         FROM exam_fee_allocations efa
         INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
         WHERE efa.notification_id = ?
           AND efa.status = 'active'
           AND ef.deleted_at IS NULL
           AND efa.student_id IN (${actPlaceholders})`,
      )
      .all(notification.id, ...activeStudentIds) as unknown as Array<{
      id: string;
      exam_fee_id: string;
      registration_id: string;
      student_id: string;
      kind: string;
      allocated_amount: number;
      match_mode: string;
      needs_confirmation: number;
      confirmation_reason: string;
      confirmed_at: string;
    }>;

    const manualPaidPaiseByReg = new Map<string, number>();
    const existingAutoByStuKind = new Map<string, Array<(typeof existingActiveRows)[number]>>();
    for (const row of existingActiveRows) {
      const regObj = regById.get(String(row.registration_id));
      const rk: AllocationFeeKind =
        regObj?.kind === 'Supplementary' || String(row.kind) === 'Supplementary'
          ? 'Supplementary'
          : 'Regular';
      if (String(row.match_mode || 'auto') === 'manual') {
        const rid = String(row.registration_id);
        manualPaidPaiseByReg.set(
          rid,
          (manualPaidPaiseByReg.get(rid) || 0) + toPaise(Number(row.allocated_amount) || 0),
        );
      } else {
        const skKey = `${String(row.student_id)}|${rk}`;
        const list = existingAutoByStuKind.get(skKey) || [];
        list.push(row);
        existingAutoByStuKind.set(skKey, list);
      }
    }

    const feeRows = db
      .prepare(
        `SELECT id, receipt_no, receipt_date, created_at, fee_head, fee_type, amount,
                matched_student_id, semester_hint
         FROM exam_fees
         WHERE deleted_at IS NULL
           AND classification != 'Ignored'
           AND fee_type != 'Revaluation'
           AND matched_student_id IN (${actPlaceholders})
         ORDER BY receipt_date ASC, created_at ASC, id ASC`,
      )
      .all(...activeStudentIds) as unknown as Array<{
      id: string;
      receipt_no: string;
      receipt_date: string;
      created_at: string;
      fee_head: string;
      fee_type: string;
      amount: number;
      matched_student_id: string;
      semester_hint: number | null;
    }>;
    const inWindowFees = feeRows.filter((f) =>
      isDateInPaymentWindow(String(f.receipt_date || ''), paymentWindow),
    );
    if (inWindowFees.length === 0 && existingActiveRows.every((r) => r.match_mode === 'manual')) {
      tryAutoIssueAcknowledgementsForStudents({
        notificationId: notification.id,
        studentIds: activeStudentIds,
      });
      return;
    }

    const usedNonThisStuAutoByFee = new Map<string, number>();
    const allCandidateFeeIds = Array.from(
      new Set([
        ...inWindowFees.map((f) => String(f.id)),
        ...existingActiveRows.filter((r) => r.match_mode !== 'manual').map((r) => String(r.exam_fee_id)),
      ]),
    );
    if (allCandidateFeeIds.length > 0) {
      const feePh = allCandidateFeeIds.map(() => '?').join(', ');
      const otherUsedRows = db
        .prepare(
          `SELECT efa.exam_fee_id, COALESCE(SUM(efa.allocated_amount), 0) AS used
           FROM exam_fee_allocations efa
           INNER JOIN exam_notifications en ON en.id = efa.notification_id
           WHERE efa.status = 'active'
             AND en.deleted_at IS NULL
             AND efa.exam_fee_id IN (${feePh})
             AND NOT (
               efa.notification_id = ?
               AND efa.match_mode = 'auto'
               AND efa.student_id IN (${actPlaceholders})
             )
           GROUP BY efa.exam_fee_id`,
        )
        .all(...allCandidateFeeIds, notification.id, ...activeStudentIds) as unknown as Array<{
        exam_fee_id: string;
        used: number;
      }>;
      for (const r of otherUsedRows) {
        usedNonThisStuAutoByFee.set(String(r.exam_fee_id), toPaise(Number(r.used) || 0));
      }
    }

    const unlinkedRows = db
      .prepare(
        `SELECT exam_fee_id, registration_id
         FROM exam_fee_allocations
         WHERE notification_id = ?
           AND status = 'unlinked'
           AND COALESCE(cleanup_batch_id, '') = ''
           AND student_id IN (${actPlaceholders})`,
      )
      .all(notification.id, ...activeStudentIds) as unknown as Array<{
      exam_fee_id: string;
      registration_id: string;
    }>;
    const manualUnlinkedKeys = new Set(
      unlinkedRows.map((u) => `${String(u.exam_fee_id)}|${String(u.registration_id)}`),
    );

    const receiptsByStuKind = new Map<string, SolverReceiptInput[]>();
    for (const fee of inWindowFees) {
      const feeKind = resolveReceiptAllocationKind(fee.fee_head, fee.fee_type);
      if (feeKind === 'Revaluation') continue;
      const feeId = String(fee.id);
      const stuId = String(fee.matched_student_id);
      const totalPaise = toPaise(Number(fee.amount) || 0);
      const nonAutoUsedPaise = usedNonThisStuAutoByFee.get(feeId) || 0;
      const availPaise = Math.max(0, totalPaise - nonAutoUsedPaise);
      if (availPaise <= 0) continue;

      const rawHint =
        fee.semester_hint !== null && fee.semester_hint !== undefined
          ? Number(fee.semester_hint)
          : NaN;
      const semesterHint = Number.isInteger(rawHint) && rawHint > 0 ? rawHint : null;

      const skKey = `${stuId}|${feeKind}`;
      const list = receiptsByStuKind.get(skKey) || [];
      list.push({
        examFeeId: feeId,
        receiptNo: String(fee.receipt_no || ''),
        receiptDate: String(fee.receipt_date || ''),
        createdAt: String(fee.created_at || ''),
        availablePaise: availPaise,
        semesterHint,
      });
      receiptsByStuKind.set(skKey, list);
    }

    const nowIso = new Date().toISOString();
    const insertAlloc = db.prepare(`
      INSERT INTO exam_fee_allocations (
        id, exam_fee_id, registration_id, notification_id, student_id, kind, semester,
        allocated_amount, match_mode, allocated_by, notes, status,
        unlink_reason, unlinked_by, unlinked_at, cleanup_batch_id,
        needs_confirmation, confirmation_reason, confirmed_by, confirmed_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?, ?, 'active', '', '', '', '', ?, ?, '', '', ?, ?)
    `);
    const updAlloc = db.prepare(
      `UPDATE exam_fee_allocations
       SET allocated_amount = ?,
           needs_confirmation = ?,
           confirmation_reason = ?,
           notes = ?,
           confirmed_by = CASE WHEN ? = 1 THEN '' ELSE confirmed_by END,
           confirmed_at = CASE WHEN ? = 1 THEN '' ELSE confirmed_at END,
           updated_at = ?
       WHERE id = ? AND status = 'active' AND match_mode = 'auto'`,
    );
    const deleteAutoAlloc = db.prepare(
      `DELETE FROM exam_fee_allocations WHERE id = ? AND match_mode = 'auto' AND status = 'active'`,
    );
    const changedRegIds = new Set<string>();
    const touchedSet = new Set<string>();

    const allStuKindKeys = new Set<string>([
      ...receiptsByStuKind.keys(),
      ...existingAutoByStuKind.keys(),
    ]);

    for (const skKey of allStuKindKeys) {
      const [stuId, kindStr] = skKey.split('|');
      const kind: AllocationFeeKind = kindStr === 'Supplementary' ? 'Supplementary' : 'Regular';
      const targets = regsByStuAndKind.get(skKey) || [];
      const existingAuto = existingAutoByStuKind.get(skKey) || [];
      const receipts = receiptsByStuKind.get(skKey) || [];

      const solverComps: SolverComponentInput[] = targets
        .map((t) => ({
          registrationId: t.id,
          kind,
          semester: t.semester,
          needPaise: Math.max(0, toPaise(t.feeDue) - (manualPaidPaiseByReg.get(t.id) || 0)),
        }))
        .filter((c) => c.needPaise > 0);

      const solved = solveStudentKindAllocations({
        components: solverComps,
        receipts,
        manualUnlinkedKeys,
      });

      const existingByPair = new Map<string, (typeof existingAuto)[number]>();
      for (const ea of existingAuto) {
        existingByPair.set(`${String(ea.exam_fee_id)}|${String(ea.registration_id)}`, ea);
      }

      const desiredByPair = new Map<string, (typeof solved.allocations)[number]>();
      for (const s of solved.allocations) {
        desiredByPair.set(`${s.examFeeId}|${s.registrationId}`, s);
      }

      // Delete obsolete auto allocations cleanly
      for (const [pairKey, ea] of existingByPair.entries()) {
        if (!desiredByPair.has(pairKey)) {
          deleteAutoAlloc.run(String(ea.id));
          changedRegIds.add(String(ea.registration_id));
          touchedSet.add(String(ea.exam_fee_id));
        }
      }

      // Insert or update desired auto allocations (idempotent when unchanged)
      for (const [pairKey, s] of desiredByPair.entries()) {
        const ea = existingByPair.get(pairKey);
        if (ea) {
          const prevPaise = toPaise(Number(ea.allocated_amount) || 0);
          const prevConfirmed = String(ea.confirmed_at || '').trim() !== '';
          const nextNeedsConf = prevConfirmed && prevPaise === s.allocatedPaise ? false : s.needsConfirmation;
          const nextConfReason = nextNeedsConf ? s.confirmationReason : '';
          const prevNeedsConf = Number(ea.needs_confirmation) === 1;
          const prevConfReason = String(ea.confirmation_reason || '');
          const amountChanged = prevPaise !== s.allocatedPaise;
          if (
            amountChanged ||
            prevNeedsConf !== nextNeedsConf ||
            prevConfReason !== nextConfReason
          ) {
            const clearConfirm = amountChanged && nextNeedsConf ? 1 : 0;
            updAlloc.run(
              s.allocatedAmount,
              nextNeedsConf ? 1 : 0,
              nextConfReason,
              s.notes,
              clearConfirm,
              clearConfirm,
              nowIso,
              String(ea.id),
            );
            changedRegIds.add(s.registrationId);
            touchedSet.add(s.examFeeId);
          }
        } else {
          const newId = `alloc_${crypto.randomUUID()}`;
          insertAlloc.run(
            newId,
            s.examFeeId,
            s.registrationId,
            notification.id,
            stuId,
            kind,
            s.semester,
            s.allocatedAmount,
            actorUsername,
            s.notes,
            s.needsConfirmation ? 1 : 0,
            s.needsConfirmation ? s.confirmationReason : '',
            nowIso,
            nowIso,
          );
          changedRegIds.add(s.registrationId);
          touchedSet.add(s.examFeeId);
        }
      }
    }

    for (const fid of touchedSet) touchedFeeIds.push(fid);

    if (changedRegIds.size > 0) {
      for (const rid of changedRegIds) {
        recalculateRegistrationRowStatus(rid, nowIso);
      }
    }

    // Attempt immediate auto-issue in the same transaction for all newly settled students
    if (!skipAutoIssue) {
      tryAutoIssueAcknowledgementsForStudents({
        notificationId: notification.id,
        studentIds: activeStudentIds,
        suppressLiveEvent,
      });
    }
  });

  return touchedFeeIds;
}

export function ensureRegistrationsAndAllocateForStudents(params: {
  studentIds: string[];
  actorUsername?: string;
}): number {
  const actorUsername = params.actorUsername || 'system';
  const cleanStudentIds = Array.from(
    new Set((params.studentIds || []).map((id) => String(id || '').trim()).filter(Boolean)),
  );
  if (cleanStudentIds.length === 0) return 0;

  const openNotifications = getAllExamNotifications('active').filter((n) => n.status === 'open');
  const stuPlaceholders = cleanStudentIds.map(() => '?').join(', ');
  const touchedFeeIds = new Set<string>();

  runInTransaction(() => {
    for (const notif of openNotifications) {
      const hasRegs = db
        .prepare('SELECT 1 FROM exam_registrations WHERE notification_id = ? LIMIT 1')
        .get(notif.id);
      if (!hasRegs) {
        syncRegistrationsAndMatchPayments(notif.id, actorUsername, {
          pruneOutOfWindow: false,
          skipClassificationRefresh: true,
        });
      } else {
        const touched = matchFeesFastIntoExistingRegistrations({
          notification: notif,
          studentIds: cleanStudentIds,
          actorUsername,
        });
        for (const fid of touched) touchedFeeIds.add(fid);
        recordNotificationPaymentDelta(notif.id, cleanStudentIds);
      }
    }

    const matchedFeesForStudents = db
      .prepare(
        `SELECT id, fee_type FROM exam_fees
         WHERE deleted_at IS NULL AND matched = 1 AND matched_student_id IN (${stuPlaceholders})`,
      )
      .all(...cleanStudentIds) as unknown as Array<{ id: string; fee_type: string }>;

    const revalFeeIds: string[] = [];
    for (const f of matchedFeesForStudents) {
      touchedFeeIds.add(String(f.id));
      if (String(f.fee_type || '').toLowerCase() === 'revaluation') {
        revalFeeIds.push(String(f.id));
      }
    }
    if (revalFeeIds.length > 0) {
      reconcileRevaluationPaymentsForPush({
        feeIds: revalFeeIds,
        matchedStudentIds: cleanStudentIds,
        actorUsername,
      });
    }

    if (touchedFeeIds.size > 0) {
      refreshExamFeeClassifications(Array.from(touchedFeeIds));
    }
  });

  return openNotifications.length;
}

export function reconcileOpenNotificationsForFeePush(params: {
  feeIds: string[];
  matchedStudentIds: string[];
  actorUsername?: string;
}): number {
  const actorUsername = params.actorUsername || 'fee-counter';
  const cleanMatchedIds = Array.from(
    new Set((params.matchedStudentIds || []).map((id) => String(id || '').trim()).filter(Boolean)),
  );
  const openNotifications = getAllExamNotifications('active').filter((n) => n.status === 'open');
  if (openNotifications.length === 0) {
    refreshExamFeeClassifications(params.feeIds);
    if (cleanMatchedIds.length > 0) {
      recordNotificationPaymentDeltaAll(cleanMatchedIds);
    }
    return 0;
  }

  const touchedFeeIds = new Set<string>(params.feeIds);
  let lazyBase: PreloadedAcademicBase | undefined;

  runInTransaction(() => {
    for (const notif of openNotifications) {
      const hasRegs = db
        .prepare('SELECT 1 FROM exam_registrations WHERE notification_id = ? LIMIT 1')
        .get(notif.id);
      if (!hasRegs) {
        if (!lazyBase) {
          const raw = loadAllStudentsAndResults();
          const catalog = getAllPaperCatalog();
          const batchProgress = ensureBatchSemesterProgressSeeded(actorUsername, new Date(), raw);
          lazyBase = { ...raw, catalog, batchProgress };
        }
        syncRegistrationsAndMatchPayments(notif.id, actorUsername, {
          pruneOutOfWindow: false,
          skipClassificationRefresh: true,
          preloadedBase: lazyBase,
        });
      } else {
        const extraTouched = matchFeesFastIntoExistingRegistrations({
          notification: notif,
          studentIds: cleanMatchedIds,
          actorUsername,
          suppressLiveEvent: true,
        });
        for (const fid of extraTouched) {
          touchedFeeIds.add(fid);
        }
        if (cleanMatchedIds.length > 0) {
          recordNotificationPaymentDelta(notif.id, cleanMatchedIds);
        }
      }
    }

    refreshExamFeeClassifications(
      lazyBase ? undefined : Array.from(touchedFeeIds),
    );
  });

  return openNotifications.length;
}

export function reconcileAllOpenNotificationsForExamFees(
  actorUsername = 'fee-counter',
  opts?: { pruneOutOfWindow?: boolean },
): number {
  const rows = db
    .prepare("SELECT id FROM exam_notifications WHERE status = 'open' AND deleted_at IS NULL ORDER BY created_at DESC")
    .all() as unknown as Array<{ id: string }>;
  if (rows.length > 0) {
    const raw = loadAllStudentsAndResults();
    const catalog = getAllPaperCatalog();
    const batchProgress = ensureBatchSemesterProgressSeeded(actorUsername, new Date(), raw);
    const sharedBase: PreloadedAcademicBase = { ...raw, catalog, batchProgress };
    for (const r of rows) {
      syncRegistrationsAndMatchPayments(String(r.id), actorUsername, {
        pruneOutOfWindow: opts?.pruneOutOfWindow ?? false,
        skipClassificationRefresh: true,
        preloadedBase: sharedBase,
      });
    }
  }
  refreshExamFeeClassifications();
  invalidateNotificationCandidatesCache();
  return rows.length;
}

function computeStudentAttentionMetaMap(params: {
  notification: ExamNotificationRecord;
  paymentWindow: ReturnType<typeof computeNotificationPaymentWindow>;
  studentIds: string[];
  regRows: Array<Record<string, unknown>>;
  paidByReg: Map<string, number>;
  feeIdsAllocatedHereByStu: Map<string, Set<string>>;
  payRows: Array<{
    exam_fee_id: string;
    student_id?: string;
    registration_id?: string;
    match_mode: string;
    needs_confirmation?: number;
    confirmation_reason?: string;
    confirmed_at?: string;
    received_at?: string;
    synced_at?: string;
    fee_created_at?: string;
    alloc_created_at?: string;
    alloc_updated_at?: string;
  }>;
  regStuIdByRegId?: Map<string, string>;
  activeByStudent: Map<string, ExamAcknowledgementRecord>;
  anyVoidedStuSet: Set<string>;
  stuStatusById: Map<string, string>;
  hasMissingOptionalByStu: Map<string, boolean>;
  unresolvedReviewSet: Set<string>;
  autoAckConfig: { enabled: boolean; enabledSince: string };
  stuFeeRows: Array<{
    id: string;
    matched_student_id: string;
    roll_no: string;
    fee_head: string;
    fee_type: string;
    amount: number;
    receipt_date: string;
    receipt_no?: string;
  }>;
  usedAllByFee: Map<string, number>;
  stuIdByRoll: Map<string, string>;
  reconcilePlan?: NotificationReconcilePlan | null;
  outOfWindowStudentSet?: Set<string>;
  persistedCleanupConflictMap: Map<string, string>;
}): Map<string, StudentAttentionMeta> {
  const {
    notification,
    paymentWindow,
    studentIds,
    regRows,
    paidByReg,
    feeIdsAllocatedHereByStu,
    payRows,
    regStuIdByRegId,
    activeByStudent,
    anyVoidedStuSet,
    stuStatusById,
    hasMissingOptionalByStu,
    unresolvedReviewSet,
    autoAckConfig,
    stuFeeRows,
    usedAllByFee,
    stuIdByRoll,
    reconcilePlan,
    outOfWindowStudentSet,
    persistedCleanupConflictMap,
  } = params;

  const targetSet = new Set(studentIds);
  const candDueCheck = new Map<string, { hasRegZeroBalance: boolean; hasSuppZeroBalance: boolean }>();
  const regCompsByStu = new Map<
    string,
    Array<{ registrationId: string; kind: AllocationFeeKind; semester: number; due: number; paid: number; status: string }>
  >();

  for (const r of regRows) {
    const sid = String(r.student_id);
    if (!targetSet.has(sid)) continue;
    const due = Number(r.fee_due) || 0;
    const paid = paidByReg.get(String(r.id)) || 0;
    const status = String(r.status || 'Eligible');
    const kind: AllocationFeeKind = String(r.kind) === 'Supplementary' ? 'Supplementary' : 'Regular';
    const list = regCompsByStu.get(sid) || [];
    list.push({
      registrationId: String(r.id),
      kind,
      semester: Number(r.semester) || 0,
      due,
      paid,
      status,
    });
    regCompsByStu.set(sid, list);

    const cur = candDueCheck.get(sid) || { hasRegZeroBalance: false, hasSuppZeroBalance: false };
    if (kind === 'Regular' && due - paid <= 0.009) cur.hasRegZeroBalance = true;
    if (kind === 'Supplementary' && due > 0 && due - paid <= 0.009) cur.hasSuppZeroBalance = true;
    candDueCheck.set(sid, cur);
  }

  // Compute confirmation flags & latest completing timestamp from active allocations in this notification
  const confFlagByStu = new Map<string, { needsConf: boolean; reason: string }>();
  const completingAtByStu = new Map<string, string>();
  for (const p of payRows) {
    const sid =
      String(p.student_id || '') ||
      (p.registration_id && regStuIdByRegId ? regStuIdByRegId.get(String(p.registration_id)) || '' : '');
    if (!sid || !targetSet.has(sid)) continue;

    if (Number(p.needs_confirmation) === 1) {
      const existing = confFlagByStu.get(sid);
      const rsn = String(p.confirmation_reason || '').trim();
      if (!existing) {
        confFlagByStu.set(sid, { needsConf: true, reason: rsn });
      } else if (!existing.reason && rsn) {
        confFlagByStu.set(sid, { needsConf: true, reason: rsn });
      }
    }

    const baseTs = String(
      p.received_at || p.synced_at || p.fee_created_at || p.alloc_created_at || '',
    ).trim();
    const confirmOrManualTs = String(
      p.confirmed_at || (p.match_mode === 'manual' ? p.alloc_updated_at || '' : ''),
    ).trim();
    const rowTs = confirmOrManualTs > baseTs ? confirmOrManualTs : baseTs;
    const prevMax = completingAtByStu.get(sid) || '';
    if (rowTs > prevMax) {
      completingAtByStu.set(sid, rowTs);
    }
  }

  // Gather surplus amounts & unallocated in-window receipts per student
  const surplusByStudent = new Map<string, number>();
  const unallocReceiptsByStu = new Map<
    string,
    Array<{ examFeeId: string; receiptNo: string; kind: AllocationFeeKind; remainingPaise: number }>
  >();

  for (const fee of stuFeeRows) {
    const stuId =
      (fee.matched_student_id && targetSet.has(fee.matched_student_id)
        ? fee.matched_student_id
        : '') ||
      stuIdByRoll.get(cleanRollMatch(fee.roll_no)) ||
      '';
    if (!stuId || !targetSet.has(stuId)) continue;
    const totalAmt = Number(fee.amount) || 0;
    const usedAmt = usedAllByFee.get(fee.id) || 0;
    const unalloc = Number((totalAmt - usedAmt).toFixed(2));
    if (unalloc <= 0.009) continue;

    const feeKind = resolveReceiptAllocationKind(fee.fee_head, fee.fee_type);
    const allocatedHere = feeIdsAllocatedHereByStu.get(stuId)?.has(fee.id) ?? false;
    const inThisWindow =
      paymentWindow.isConfigured && isDateInPaymentWindow(fee.receipt_date, paymentWindow);
    const dueInfo = candDueCheck.get(stuId);
    const matchesSatisfiedKind =
      feeKind === 'Supplementary'
        ? Boolean(dueInfo?.hasSuppZeroBalance)
        : Boolean(dueInfo?.hasRegZeroBalance);

    const comps = regCompsByStu.get(stuId) || [];
    const hasUnpaidOther =
      feeKind !== 'Revaluation' &&
      comps.some(
        (c) =>
          c.kind !== feeKind &&
          c.status !== 'Withdrawn' &&
          c.status !== 'Exempt' &&
          toPaise(c.due) - toPaise(c.paid) > 0,
      );

    if (feeKind !== 'Revaluation' && inThisWindow) {
      const remPaise = toPaise(unalloc);
      if (remPaise > 0) {
        const list = unallocReceiptsByStu.get(stuId) || [];
        list.push({
          examFeeId: fee.id,
          receiptNo: String(fee.receipt_no || ''),
          kind: feeKind,
          remainingPaise: remPaise,
        });
        unallocReceiptsByStu.set(stuId, list);
      }
    }

    if (allocatedHere || (inThisWindow && (matchesSatisfiedKind || hasUnpaidOther))) {
      surplusByStudent.set(
        stuId,
        Number(((surplusByStudent.get(stuId) || 0) + unalloc).toFixed(2)),
      );
    }
  }

  const out = new Map<string, StudentAttentionMeta>();
  for (const sid of studentIds) {
    const comps = regCompsByStu.get(sid) || [];
    const unpaidComps = comps
      .filter((c) => c.status !== 'Withdrawn' && c.status !== 'Exempt')
      .map((c) => ({
        registrationId: c.registrationId,
        kind: c.kind,
        semester: c.semester,
        remainingNeedPaise: Math.max(0, toPaise(c.due) - toPaise(c.paid)),
      }))
      .filter((c) => c.remainingNeedPaise > 0);

    const unallocReceipts = unallocReceiptsByStu.get(sid) || [];
    const crossTypeSurplusSuggestions =
      unallocReceipts.length > 0 && unpaidComps.length > 0
        ? detectCrossTypeSurplusSuggestions({
            unallocatedReceipts: unallocReceipts,
            unpaidComponents: unpaidComps,
          })
        : [];

    const activeComps = comps.filter((c) => c.status !== 'Withdrawn');
    const payableComps = activeComps.filter(
      (c) => c.status !== 'Exempt' && (c.due > 0 || c.paid > 0),
    );
    const hasPayableActiveComp = payableComps.length > 0;
    const everyActiveCompPaid =
      hasPayableActiveComp &&
      payableComps.every((c) => c.due <= c.paid + 0.009 || c.status === 'Paid' || c.status === 'Acknowledged');

    const hasOutOfWindowMatch =
      Boolean(reconcilePlan?.outOfWindowStudentSet.has(sid)) ||
      Boolean(outOfWindowStudentSet?.has(sid));

    const conf = confFlagByStu.get(sid);
    const evalAuto = evaluateCandidateAutoAckEligibility({
      notification,
      studentStatus: stuStatusById.get(sid) || 'Active',
      hasActiveAck: activeByStudent.has(sid),
      hasAnyVoidedAck: anyVoidedStuSet.has(sid),
      everyActiveCompPaid,
      hasPayableActiveComp,
      hasAllocationConfirmationNeeded: Boolean(conf?.needsConf),
      crossTypeSurplusSuggestionsCount: crossTypeSurplusSuggestions.length,
      hasMissingOptional: Boolean(hasMissingOptionalByStu.get(sid)),
      hasUnresolvedReview: unresolvedReviewSet.has(sid),
      hasOutOfWindowMatch,
      completingPaymentAt: completingAtByStu.get(sid) || '',
      config: autoAckConfig,
    });

    const liveConflict = reconcilePlan?.ackConflictStudentMap.get(sid) || '';
    const cleanupConflict = persistedCleanupConflictMap.get(sid) || '';
    const ackConflictReason = liveConflict || cleanupConflict;

    out.set(sid, {
      unallocatedSurplusAmount: surplusByStudent.get(sid) || 0,
      hasAckConflict: Boolean(ackConflictReason),
      ackConflictReason,
      hasOutOfWindowMatch,
      hasAllocationConfirmationNeeded: Boolean(conf?.needsConf),
      allocationMismatchReason: conf?.reason || '',
      crossTypeSurplusSuggestions,
      autoIssueBlockedReason: evalAuto.blockReason,
      readyToIssueReason: evalAuto.readyToIssue ? evalAuto.readyReason : '',
    });
  }

  return out;
}

function computeCandidatesSummaryFromLists(params: {
  freshNotif: ExamNotificationRecord;
  regular: ExamCandidateItem[];
  arrears: ExamCandidateItem[];
  combined: CombinedExamCandidate[];
  allAcknowledgements: ExamAcknowledgementRecord[];
  visibleAcknowledgements: ExamAcknowledgementRecord[];
  activeByStudent: Map<string, ExamAcknowledgementRecord>;
  paymentWindow: ReturnType<typeof computeNotificationPaymentWindow>;
}): ExamNotificationCandidatesResponse['summary'] {
  const {
    freshNotif,
    regular,
    arrears,
    combined,
    allAcknowledgements,
    visibleAcknowledgements,
    activeByStudent,
  } = params;
  return {
    regularCount: regular.length,
    arrearsCount: arrears.length,
    missingOptionalCount: regular.filter((c) => c.missingOptionalGroups.length > 0).length,
    feeConfigured: Boolean(freshNotif.feeSchedule),
    needsAttentionCount: combined.filter((c) => c.needsAttention).length,
    regPaidSuppPendingCount: combined.filter((c) => c.pendingBadge === 'Supplementary pending').length,
    suppPaidRegPendingCount: combined.filter((c) => c.pendingBadge === 'Regular pending').length,
    acknowledgementCount: activeByStudent.size,
    needsVerificationCount: combined.filter((c) => c.needsVerification).length,
    overpaidCount: combined.filter((c) => c.hasOverpaymentWarning).length,
    ackConflictCount: combined.filter((c) => c.hasAckConflict).length,
    voidedAckMissingPaymentCount: combined.filter((c) => c.hasVoidedAckMissingPayment).length,
    hiddenAcknowledgementCount: Math.max(0, allAcknowledgements.length - visibleAcknowledgements.length),
    outOfWindowMatchCount: combined.filter((c) => c.hasOutOfWindowMatch).length,
    allocationNeedsConfirmationCount: combined.filter((c) => c.hasAllocationConfirmationNeeded).length,
    surplusSuggestionCount: combined.filter((c) => (c.crossTypeSurplusSuggestions?.length || 0) > 0).length,
    autoIssueBlockedCount: combined.filter((c) => Boolean(c.autoIssueBlockedReason)).length,
  };
}

function patchNotificationCandidatesPayloadStudents(params: {
  entry: CandidatesCacheEntry;
  notification: ExamNotificationRecord;
  studentIds: string[];
  includeHidden: boolean;
  nextVersion: string;
}): {
  payload: ExamNotificationCandidatesResponse;
  changedStudentIds: string[];
  changedRegular: ExamCandidateItem[];
  changedArrears: ExamCandidateItem[];
  changedCombined: CombinedExamCandidate[];
} {
  const { entry, notification, studentIds, includeHidden, nextVersion } = params;
  const cleanIds = Array.from(new Set(studentIds.filter(Boolean)));
  const targetSet = new Set(cleanIds);
  const prevPayload = entry.payload;
  const freshNotif = getExamNotificationById(notification.id) || prevPayload.notification || notification;
  const paymentWindow = computeNotificationPaymentWindow(freshNotif);

  const {
    all: allAcknowledgements,
    visible: visibleAcknowledgements,
    activeByStudent,
    latestVoidedByStudent,
  } = loadAcknowledgementsForNotification(freshNotif.id);
  const acknowledgements = includeHidden ? allAcknowledgements : visibleAcknowledgements;
  const latestReconcileBatch = getLatestReconcileBatchForNotification(freshNotif.id);

  if (cleanIds.length === 0) {
    const updatedPayload: ExamNotificationCandidatesResponse = {
      ...prevPayload,
      notification: freshNotif,
      acknowledgements,
      latestReconcileBatch,
      cacheVersion: nextVersion,
      deltaSeq: candidatesDeltaSeq,
      summary: computeCandidatesSummaryFromLists({
        freshNotif,
        regular: prevPayload.regular,
        arrears: prevPayload.arrears,
        combined: prevPayload.combined || [],
        allAcknowledgements,
        visibleAcknowledgements,
        activeByStudent,
        paymentWindow,
      }),
    };
    entry.version = nextVersion;
    entry.deltaSeq = candidatesDeltaSeq;
    entry.dirtyStudentIds.clear();
    entry.payload = updatedPayload;
    return {
      payload: updatedPayload,
      changedStudentIds: [],
      changedRegular: [],
      changedArrears: [],
      changedCombined: [],
    };
  }

  const placeholders = cleanIds.map(() => '?').join(', ');
  const regRows = db
    .prepare(
      `SELECT * FROM exam_registrations
       WHERE notification_id = ? AND student_id IN (${placeholders})`,
    )
    .all(freshNotif.id, ...cleanIds) as unknown as Array<Record<string, unknown>>;

  const payRows = db
    .prepare(
      `SELECT efa.id AS allocation_id, efa.registration_id, efa.exam_fee_id, efa.student_id,
              efa.allocated_amount, efa.match_mode,
              efa.needs_confirmation, efa.confirmation_reason, efa.confirmed_by, efa.confirmed_at,
              efa.created_at AS alloc_created_at, efa.updated_at AS alloc_updated_at,
              ef.payment_ref, ef.receipt_no, ef.receipt_date, ef.fee_head, ef.fee_type,
              ef.amount AS total_amount, ef.classification AS fee_classification,
              ef.received_at, ef.synced_at, ef.created_at AS fee_created_at
       FROM exam_fee_allocations efa
       INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
       WHERE efa.notification_id = ?
         AND efa.student_id IN (${placeholders})
         AND efa.status = 'active'
         AND ef.deleted_at IS NULL
         AND COALESCE(ef.classification, '') != 'Ignored'
       ORDER BY ef.receipt_date ASC, efa.created_at ASC`,
    )
    .all(freshNotif.id, ...cleanIds) as unknown as Array<{
      allocation_id: string;
      registration_id: string;
      exam_fee_id: string;
      student_id: string;
      allocated_amount: number;
      match_mode: 'auto' | 'manual';
      needs_confirmation: number;
      confirmation_reason: string;
      confirmed_by: string;
      confirmed_at: string;
      alloc_created_at: string;
      alloc_updated_at: string;
      payment_ref: string;
      receipt_no: string;
      receipt_date: string;
      fee_head: ExamFeeHead;
      fee_type: string;
      total_amount: number;
      fee_classification: string;
      received_at: string;
      synced_at: string;
      fee_created_at: string;
    }>;

  const regByKey = new Map<string, Record<string, unknown>>();
  for (const reg of regRows) {
    const semKey = Number(reg.semester) || 0;
    regByKey.set(`${String(reg.student_id)}|${String(reg.kind)}|${semKey}`, reg);
    if (!regByKey.has(`${String(reg.student_id)}|${String(reg.kind)}`)) {
      regByKey.set(`${String(reg.student_id)}|${String(reg.kind)}`, reg);
    }
  }

  const txByReg = new Map<string, string[]>();
  const recByReg = new Map<string, string[]>();
  const allocReceiptsByReg = new Map<string, CandidateAllocatedReceiptItem[]>();
  const paidByReg = new Map<string, number>();
  const feeIdsAllocatedHereByStu = new Map<string, Set<string>>();

  for (const p of payRows) {
    const sid = String(p.student_id);
    const fSet = feeIdsAllocatedHereByStu.get(sid) || new Set<string>();
    fSet.add(String(p.exam_fee_id));
    feeIdsAllocatedHereByStu.set(sid, fSet);

    const allocAmt = Number(p.allocated_amount) || 0;
    paidByReg.set(
      p.registration_id,
      Number(((paidByReg.get(p.registration_id) || 0) + allocAmt).toFixed(2)),
    );
    if (p.payment_ref) {
      const list = txByReg.get(p.registration_id) || [];
      if (!list.includes(p.payment_ref)) list.push(p.payment_ref);
      txByReg.set(p.registration_id, list);
    }
    if (p.receipt_no) {
      const list = recByReg.get(p.registration_id) || [];
      if (!list.includes(p.receipt_no)) list.push(p.receipt_no);
      recByReg.set(p.registration_id, list);
    }
    const rList = allocReceiptsByReg.get(p.registration_id) || [];
    rList.push({
      allocationId: String(p.allocation_id),
      examFeeId: String(p.exam_fee_id),
      receiptNo: String(p.receipt_no || ''),
      receiptDate: String(p.receipt_date || ''),
      paymentRef: String(p.payment_ref || ''),
      feeHead: p.fee_head,
      amount: Number(p.total_amount) || 0,
      allocatedAmount: allocAmt,
      matchMode: p.match_mode === 'manual' ? 'manual' : 'auto',
      needsConfirmation: Number(p.needs_confirmation) === 1,
      confirmationReason: String(p.confirmation_reason || ''),
      confirmedBy: String(p.confirmed_by || ''),
      confirmedAt: String(p.confirmed_at || ''),
    });
    allocReceiptsByReg.set(p.registration_id, rList);
  }

  // Attention metadata (surplus, cross-type suggestions, confirmations, auto-ack holds, conflicts) strictly for target studentIds
  const stuIdByRoll = new Map<string, string>();
  const stuStatusById = new Map<string, string>();
  const hasMissingOptionalByStu = new Map<string, boolean>();
  for (const c of prevPayload.combined || []) {
    if (targetSet.has(c.studentId)) {
      const cr = cleanRollMatch(c.regNo);
      if (cr) stuIdByRoll.set(cr, c.studentId);
      stuStatusById.set(c.studentId, c.studentStatus);
      hasMissingOptionalByStu.set(
        c.studentId,
        c.regularComponents.some((rc) => rc.missingOptionalGroups.length > 0),
      );
    }
  }

  const targetRolls = Array.from(stuIdByRoll.keys());
  const rollPlaceholders = targetRolls.map(() => '?').join(', ');
  const stuFeeRows = (
    targetRolls.length > 0
      ? db
          .prepare(
            `SELECT id, matched_student_id, roll_no, fee_head, fee_type, amount, receipt_date, receipt_no
             FROM exam_fees
             WHERE deleted_at IS NULL
               AND classification != 'Ignored'
               AND fee_type != 'Revaluation'
               AND (matched_student_id IN (${placeholders})
                 OR UPPER(REPLACE(roll_no, ' ', '')) IN (${rollPlaceholders}))`,
          )
          .all(...cleanIds, ...targetRolls)
      : db
          .prepare(
            `SELECT id, matched_student_id, roll_no, fee_head, fee_type, amount, receipt_date, receipt_no
             FROM exam_fees
             WHERE deleted_at IS NULL
               AND classification != 'Ignored'
               AND fee_type != 'Revaluation'
               AND matched_student_id IN (${placeholders})`,
          )
          .all(...cleanIds)
  ) as unknown as Array<{
    id: string;
    matched_student_id: string;
    roll_no: string;
    fee_head: string;
    fee_type: string;
    amount: number;
    receipt_date: string;
    receipt_no: string;
  }>;

  const usedAllByFee = new Map<string, number>();
  if (stuFeeRows.length > 0) {
    const fIds = stuFeeRows.map((f) => String(f.id));
    const fPh = fIds.map(() => '?').join(', ');
    const usedRows = db
      .prepare(
        `SELECT efa.exam_fee_id, COALESCE(SUM(efa.allocated_amount), 0) AS used_amount
         FROM exam_fee_allocations efa
         INNER JOIN exam_notifications en ON en.id = efa.notification_id
         INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
         WHERE efa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL
           AND efa.exam_fee_id IN (${fPh})
         GROUP BY efa.exam_fee_id`,
      )
      .all(...fIds) as unknown as Array<{ exam_fee_id: string; used_amount: number }>;
    for (const u of usedRows) {
      usedAllByFee.set(String(u.exam_fee_id), Number(u.used_amount) || 0);
    }
  }

  const latestCleanup = getLatestPaymentCleanupReport();
  const persistedCleanupConflictMap = new Map<string, string>();
  if (latestCleanup) {
    for (const c of latestCleanup.issuedAckConflicts) {
      if (
        c.notificationId === freshNotif.id &&
        targetSet.has(c.studentId) &&
        activeByStudent.has(c.studentId)
      ) {
        const msg = `Issued acknowledgement affected by payment cleanup: ${c.receiptNo || c.allocationId} (${c.reason})`;
        const prev = persistedCleanupConflictMap.get(c.studentId);
        persistedCleanupConflictMap.set(c.studentId, prev ? `${prev}; ${msg}` : msg);
      }
    }
  }

  const voidedStuRows = db
    .prepare(
      `SELECT DISTINCT student_id FROM exam_acknowledgements
       WHERE notification_id = ? AND status = 'Voided' AND student_id IN (${placeholders})`,
    )
    .all(freshNotif.id, ...cleanIds) as unknown as Array<{ student_id: string }>;
  const anyVoidedStuSet = new Set(voidedStuRows.map((r) => String(r.student_id)));
  const unresolvedReviewSet = loadUnresolvedReviewStudentSet(cleanIds);
  const autoAckConfig = getAutoIssueAckConfigFromDb();

  const studentOutOfWindow = new Map<string, boolean>();
  const studentAckConflict = new Map<string, string>();
  for (const p of payRows) {
    if (p.match_mode === 'manual') continue;
    const sid = String(p.student_id);
    const isProtected = activeByStudent.has(sid);
    let invalidReason = '';
    if (String(p.fee_classification || '') === 'Ignored') {
      invalidReason = 'Receipt is marked Ignored';
    } else if (!paymentWindow.isConfigured) {
      invalidReason = 'Notification Apply From payment window is not configured';
    } else if (!isDateInPaymentWindow(String(p.receipt_date || ''), paymentWindow)) {
      invalidReason = `Receipt date ${p.receipt_date || 'missing'} is outside Payment Window (${paymentWindow.applyFrom} to ${paymentWindow.endDate})`;
    }
    if (invalidReason) {
      if (isProtected) {
        if (!studentAckConflict.has(sid)) {
          studentAckConflict.set(sid, `${p.receipt_no || p.exam_fee_id}: ${invalidReason}`);
        }
      } else {
        studentOutOfWindow.set(sid, true);
      }
    }
  }

  const studentOutOfWindowSet = new Set<string>(
    Array.from(studentOutOfWindow.entries())
      .filter(([, v]) => Boolean(v))
      .map(([k]) => k),
  );
  const attentionMetaMap = computeStudentAttentionMetaMap({
    notification: freshNotif,
    paymentWindow,
    studentIds: cleanIds,
    regRows,
    paidByReg,
    feeIdsAllocatedHereByStu,
    payRows,
    activeByStudent,
    anyVoidedStuSet,
    stuStatusById,
    hasMissingOptionalByStu,
    unresolvedReviewSet,
    autoAckConfig,
    stuFeeRows,
    usedAllByFee,
    stuIdByRoll,
    outOfWindowStudentSet: studentOutOfWindowSet,
    persistedCleanupConflictMap,
  });
  for (const sid of cleanIds) {
    const m = attentionMetaMap.get(sid);
    if (!m) continue;
    const cReason = studentAckConflict.get(sid) || persistedCleanupConflictMap.get(sid) || '';
    if (cReason) {
      m.hasAckConflict = true;
      m.ackConflictReason = cReason;
    }
    if (studentOutOfWindow.get(sid)) {
      m.hasOutOfWindowMatch = true;
    }
  }

  const hydrateCandidate = (item: ExamCandidateItem): ExamCandidateItem => {
    const activeAck = activeByStudent.get(item.studentId);
    if (item.kind === 'Regular') {
      const semKey = item.regularSemester || 0;
      const reg =
        regByKey.get(`${item.studentId}|Regular|${semKey}`) ||
        regByKey.get(`${item.studentId}|Regular`);
      if (!reg) return item;
      const regId = String(reg.id);
      const activePaid = paidByReg.get(regId) || 0;
      const derivedStatus = deriveComponentStatusFromAllocations({
        storedStatus: String(reg.status || 'Eligible'),
        feeDue: item.feeDue ?? (Number(reg.fee_due) || 0),
        activePaid,
        hasActiveAck: Boolean(activeAck),
        isPartialAck: Boolean(activeAck?.isPartial),
      });
      return {
        ...item,
        registrationId: regId,
        registrationStatus: derivedStatus,
        feePaid: activePaid,
        acknowledgementNo: activeAck?.acknowledgementNo || '',
        transactionIds: txByReg.get(regId) || [],
        receiptNos: recByReg.get(regId) || [],
      };
    }

    const stuSuppRegs = regRows.filter(
      (r) => String(r.student_id) === item.studentId && String(r.kind) === 'Supplementary',
    );
    if (stuSuppRegs.length === 0) return item;
    const firstReg = stuSuppRegs[0];
    const totalPaid = Number(
      stuSuppRegs.reduce((s, r) => s + (paidByReg.get(String(r.id)) || 0), 0).toFixed(2),
    );
    const totalDueSupp = Number(
      stuSuppRegs.reduce((s, r) => s + (Number(r.fee_due) || 0), 0).toFixed(2),
    );
    const allExempt = stuSuppRegs.every((r) => String(r.status) === 'Exempt');
    const allPaid = stuSuppRegs.every((r) => {
      const sStatus = deriveComponentStatusFromAllocations({
        storedStatus: String(r.status || 'Eligible'),
        feeDue: Number(r.fee_due) || 0,
        activePaid: paidByReg.get(String(r.id)) || 0,
        hasActiveAck: Boolean(activeAck),
        isPartialAck: Boolean(activeAck?.isPartial),
      });
      return sStatus === 'Paid' || sStatus === 'Acknowledged' || sStatus === 'Exempt';
    });
    const derivedSuppStatus: ExamRegistrationStatus =
      activeAck && (!activeAck.isPartial || allPaid)
        ? 'Acknowledged'
        : allExempt
          ? 'Exempt'
          : allPaid && totalDueSupp > 0
            ? 'Paid'
            : totalPaid > 0
              ? 'Partially Paid'
              : 'Eligible';

    const txSet = new Set<string>();
    const recSet = new Set<string>();
    for (const sr of stuSuppRegs) {
      const rid = String(sr.id);
      (txByReg.get(rid) || []).forEach((t) => txSet.add(t));
      (recByReg.get(rid) || []).forEach((rn) => recSet.add(rn));
    }
    return {
      ...item,
      registrationId: String(firstReg.id),
      registrationStatus: derivedSuppStatus,
      feePaid: totalPaid,
      acknowledgementNo: activeAck?.acknowledgementNo || '',
      transactionIds: Array.from(txSet),
      receiptNos: Array.from(recSet),
    };
  };

  const changedRegular: ExamCandidateItem[] = [];
  const nextRegular = prevPayload.regular.map((item) => {
    if (!targetSet.has(item.studentId)) return item;
    const nextItem = hydrateCandidate(item);
    changedRegular.push(nextItem);
    return nextItem;
  });

  const changedArrears: ExamCandidateItem[] = [];
  const nextArrears = prevPayload.arrears.map((item) => {
    if (!targetSet.has(item.studentId)) return item;
    const nextItem = hydrateCandidate(item);
    changedArrears.push(nextItem);
    return nextItem;
  });

  const regAllocatedReceiptsByStudentSem = new Map<string, CandidateAllocatedReceiptItem[]>();
  const suppHydrationByStudentSem = new Map<
    string,
    {
      registrationId: string | null;
      feePaid: number;
      status: ExamRegistrationStatus;
      transactionIds: string[];
      receiptNos: string[];
      allocatedReceipts: CandidateAllocatedReceiptItem[];
    }
  >();

  for (const reg of regRows) {
    const regId = String(reg.id);
    const stuId = String(reg.student_id);
    const semKey = Number(reg.semester) || 0;
    if (String(reg.kind) === 'Regular') {
      regAllocatedReceiptsByStudentSem.set(`${stuId}|${semKey}`, allocReceiptsByReg.get(regId) || []);
    } else if (String(reg.kind) === 'Supplementary') {
      const activePaid = paidByReg.get(regId) || 0;
      const activeAck = activeByStudent.get(stuId);
      const derivedStatus = deriveComponentStatusFromAllocations({
        storedStatus: String(reg.status || 'Eligible'),
        feeDue: Number(reg.fee_due) || 0,
        activePaid,
        hasActiveAck: Boolean(activeAck),
        isPartialAck: Boolean(activeAck?.isPartial),
      });
      suppHydrationByStudentSem.set(`${stuId}|${semKey}`, {
        registrationId: regId,
        feePaid: activePaid,
        status: derivedStatus,
        transactionIds: txByReg.get(regId) || [],
        receiptNos: recByReg.get(regId) || [],
        allocatedReceipts: allocReceiptsByReg.get(regId) || [],
      });
    }
  }

  const changedCombined: CombinedExamCandidate[] = [];
  const nextCombined = (prevPayload.combined || []).map((item) => {
    if (!targetSet.has(item.studentId)) return item;
    const sid = item.studentId;
    const ack = activeByStudent.get(sid) || null;
    const voidedAck = !ack ? latestVoidedByStudent.get(sid) || null : null;

    const regularComponents = item.regularComponents.map((rc) => {
      const reg =
        regByKey.get(`${sid}|Regular|${rc.semester}`) || regByKey.get(`${sid}|Regular`);
      const regId = reg ? String(reg.id) : rc.registrationId;
      const feeDue = rc.feeDue;
      const feePaid = regId ? paidByReg.get(regId) || 0 : 0;
      const balance = Math.max(0, Number((feeDue - feePaid).toFixed(2)));
      let compStatus: ExamRegistrationStatus = reg
        ? deriveComponentStatusFromAllocations({
            storedStatus: String(reg.status || 'Eligible'),
            feeDue,
            activePaid: feePaid,
            hasActiveAck: Boolean(ack),
            isPartialAck: Boolean(ack?.isPartial),
          })
        : rc.registrationStatus;
      if (compStatus !== 'Exempt' && compStatus !== 'Withdrawn' && compStatus !== 'Acknowledged') {
        compStatus = feeDue > 0 && feePaid >= feeDue ? 'Paid' : feePaid > 0 ? 'Partially Paid' : 'Eligible';
      }
      return {
        ...rc,
        registrationId: regId,
        feePaid,
        balance,
        registrationStatus: compStatus,
        transactionIds: regId ? txByReg.get(regId) || [] : [],
        receiptNos: regId ? recByReg.get(regId) || [] : [],
        allocatedReceipts: regAllocatedReceiptsByStudentSem.get(`${sid}|${rc.semester}`) || [],
      };
    });

    const supplementaryComponents = item.supplementaryComponents.map((sc) => {
      const hyd = suppHydrationByStudentSem.get(`${sid}|${sc.semester}`);
      const selectedCount = sc.selectedPaperCodes.length;
      const feeDue = sc.feeDue;
      const feePaid = Number(hyd?.feePaid ?? 0);
      const balance = Math.max(0, Number((feeDue - feePaid).toFixed(2)));
      let compStatus: ExamRegistrationStatus = hyd?.status || 'Eligible';
      if (compStatus !== 'Exempt' && compStatus !== 'Withdrawn' && compStatus !== 'Acknowledged') {
        if (selectedCount === 0) {
          compStatus = feePaid > 0 ? 'Paid' : 'Exempt';
        } else {
          compStatus =
            feeDue > 0 && feePaid >= feeDue ? 'Paid' : feePaid > 0 ? 'Partially Paid' : 'Eligible';
        }
      }
      return {
        ...sc,
        registrationId: hyd?.registrationId ?? sc.registrationId,
        feePaid,
        balance,
        registrationStatus: compStatus,
        transactionIds: hyd?.transactionIds || [],
        receiptNos: hyd?.receiptNos || [],
        allocatedReceipts: hyd?.allocatedReceipts || [],
      };
    });

    const totalDue = Number(
      (
        regularComponents.reduce((s, c) => s + c.feeDue, 0) +
        supplementaryComponents.reduce((s, c) => s + c.feeDue, 0)
      ).toFixed(2),
    );
    const totalPaid = Number(
      (
        regularComponents.reduce((s, c) => s + c.feePaid, 0) +
        supplementaryComponents.reduce((s, c) => s + c.feePaid, 0)
      ).toFixed(2),
    );
    const totalBalance = Math.max(0, Number((totalDue - totalPaid).toFixed(2)));

    const activeRegComps = regularComponents.filter((c) => c.registrationStatus !== 'Withdrawn');
    const activeSuppComps = supplementaryComponents.filter(
      (c) =>
        c.registrationStatus !== 'Withdrawn' &&
        (c.selectedPaperCodes.length > 0 || c.feeDue > 0 || c.feePaid > 0),
    );
    const hasRegular = activeRegComps.length > 0;
    const hasSupplementary = activeSuppComps.length > 0;
    const regPaid =
      hasRegular && activeRegComps.every((c) => isComponentPaidStatus(c.registrationStatus));
    const regPending =
      hasRegular && activeRegComps.some((c) => !isComponentPaidStatus(c.registrationStatus));
    const suppPaid =
      hasSupplementary && activeSuppComps.every((c) => isComponentPaidStatus(c.registrationStatus));
    const suppPending =
      hasSupplementary && activeSuppComps.some((c) => !isComponentPaidStatus(c.registrationStatus));

    let pendingBadge: CombinedExamCandidate['pendingBadge'] = null;
    if (regPaid && suppPending) pendingBadge = 'Supplementary pending';
    else if (suppPaid && regPending) pendingBadge = 'Regular pending';
    else if (regPending && suppPending) pendingBadge = 'Both pending';
    else if (totalPaid > 0 && totalBalance > 0) pendingBadge = 'Partially paid';

    const everyActiveCompPaid = (!hasRegular || regPaid) && (!hasSupplementary || suppPaid);
    const overallStatus: CombinedExamCandidate['overallStatus'] = everyActiveCompPaid
      ? ack && ack.status === 'Issued'
        ? 'Acknowledged'
        : 'Paid'
      : 'Not Paid';

    const txSet = new Set<string>();
    const recSet = new Set<string>();
    for (const rc of regularComponents) {
      rc.transactionIds.forEach((t) => txSet.add(t));
      rc.receiptNos.forEach((r) => recSet.add(r));
    }
    for (const sc of supplementaryComponents) {
      sc.transactionIds.forEach((t) => txSet.add(t));
      sc.receiptNos.forEach((r) => recSet.add(r));
    }

    const attMeta = attentionMetaMap.get(sid);
    const unallocatedSurplusAmount = Number((attMeta?.unallocatedSurplusAmount || 0).toFixed(2));
    const hasOverpaymentWarning = unallocatedSurplusAmount > 0.009;
    const ackConflictReason = attMeta?.ackConflictReason || '';
    const hasAckConflict = Boolean(attMeta?.hasAckConflict);
    const hasOutOfWindowMatch = Boolean(attMeta?.hasOutOfWindowMatch);
    const hasAllocationConfirmationNeeded = Boolean(attMeta?.hasAllocationConfirmationNeeded);
    const allocationMismatchReason = attMeta?.allocationMismatchReason || '';
    const crossTypeSurplusSuggestions = attMeta?.crossTypeSurplusSuggestions || [];
    const autoIssueBlockedReason = attMeta?.autoIssueBlockedReason || '';
    const readyToIssueReason = attMeta?.readyToIssueReason || '';
    const hasVoidedAckMissingPayment = Boolean(!ack && voidedAck && !everyActiveCompPaid);

    const needsAttentionReasons: string[] = [];
    if (pendingBadge) needsAttentionReasons.push(pendingBadge);
    if (item.needsVerification) needsAttentionReasons.push('Verify optional paper');
    if (regularComponents.some((rc) => rc.missingOptionalGroups.length > 0)) {
      needsAttentionReasons.push('Missing optional paper choice');
    }
    if (hasAllocationConfirmationNeeded) {
      needsAttentionReasons.push('Allocation needs confirmation');
    }
    if (crossTypeSurplusSuggestions.length > 0) {
      needsAttentionReasons.push(
        crossTypeSurplusSuggestions[0].message || 'Cross-type surplus available',
      );
    }
    if (autoIssueBlockedReason && !ack && !readyToIssueReason) {
      needsAttentionReasons.push(`Not issued automatically: ${autoIssueBlockedReason}`);
    }
    if (hasOverpaymentWarning) needsAttentionReasons.push('Unallocated / Overpaid');
    if (hasAckConflict) needsAttentionReasons.push('Issued Ack Conflict');
    if (hasVoidedAckMissingPayment) {
      needsAttentionReasons.push('Acknowledgement voided - payment missing');
    }
    if (hasOutOfWindowMatch) {
      needsAttentionReasons.push('Out-of-Window Match (Reconcile needed)');
    }
    if (ack?.needsRegNoReissue) {
      needsAttentionReasons.push('Acknowledgement needs Reg No reissue');
    }

    const nextCombinedItem: CombinedExamCandidate = {
      ...item,
      hasRegular,
      hasSupplementary,
      regularComponents,
      regularComponent: regularComponents[0] || null,
      supplementaryComponents,
      feeDue: totalDue,
      feePaid: totalPaid,
      balance: totalBalance,
      overallStatus,
      pendingBadge,
      needsAttention: needsAttentionReasons.length > 0,
      hasOverpaymentWarning,
      unallocatedSurplusAmount,
      hasAckConflict,
      ackConflictReason,
      hasVoidedAckMissingPayment,
      hasOutOfWindowMatch,
      hasAllocationConfirmationNeeded,
      allocationMismatchReason,
      crossTypeSurplusSuggestions,
      autoIssueBlockedReason,
      readyToIssueReason,
      needsAttentionReasons,
      acknowledgement: ack,
      voidedAcknowledgement: voidedAck,
      acknowledgementNo: ack?.acknowledgementNo || '',
      transactionIds: Array.from(txSet),
      receiptNos: Array.from(recSet),
    };
    changedCombined.push(nextCombinedItem);
    return nextCombinedItem;
  });

  const updatedPayload: ExamNotificationCandidatesResponse = {
    ...prevPayload,
    notification: freshNotif,
    regular: nextRegular,
    arrears: nextArrears,
    combined: nextCombined,
    acknowledgements,
    latestReconcileBatch,
    cacheVersion: nextVersion,
    deltaSeq: candidatesDeltaSeq,
    summary: computeCandidatesSummaryFromLists({
      freshNotif,
      regular: nextRegular,
      arrears: nextArrears,
      combined: nextCombined,
      allAcknowledgements,
      visibleAcknowledgements,
      activeByStudent,
      paymentWindow,
    }),
  };

  entry.version = nextVersion;
  entry.deltaSeq = candidatesDeltaSeq;
  entry.dirtyStudentIds.clear();
  entry.payload = updatedPayload;

  return {
    payload: updatedPayload,
    changedStudentIds: cleanIds,
    changedRegular,
    changedArrears,
    changedCombined,
  };
}

export function getCandidatesDeltaOrFullResponse(
  notification: ExamNotificationRecord,
  opts: {
    knownVersion?: string;
    sinceSeq?: number;
    includeHiddenAcknowledgements?: boolean;
    forceSync?: boolean;
  },
):
  | { kind: 'unchanged'; version: string; deltaSeq: number }
  | {
      kind: 'delta';
      cacheVersion: string;
      deltaSeq: number;
      changedStudentIds: string[];
      changedRegular: ExamCandidateItem[];
      changedArrears: ExamCandidateItem[];
      changedCombined: CombinedExamCandidate[];
      acknowledgements: ExamAcknowledgementRecord[];
      summary: ExamNotificationCandidatesResponse['summary'];
      latestReconcileBatch: ReconcileBatchSummary | null;
    }
  | { kind: 'full'; payload: ExamNotificationCandidatesResponse } {
  const includeHidden = Boolean(opts.includeHiddenAcknowledgements);
  const state = computeCandidatesStateParts(notification.id, includeHidden);

  if (!opts.forceSync && opts.knownVersion && opts.knownVersion === state.version) {
    return { kind: 'unchanged', version: state.version, deltaSeq: candidatesDeltaSeq };
  }

  const cacheKey = `${notification.id}:${includeHidden ? '1' : '0'}`;
  const cached = candidatesPayloadCache.get(cacheKey);
  const sinceSeq = Number(opts.sinceSeq || 0);

  if (
    !opts.forceSync &&
    sinceSeq > 0 &&
    sinceSeq >= candidatesStructuralResetSeq &&
    cached &&
    cached.structuralVersion === state.structuralVersion
  ) {
    const clientChangedIds = new Set<string>();
    for (const d of candidatesDeltaLog) {
      if (d.seq > sinceSeq && d.notificationId === notification.id) {
        for (const sid of d.studentIds) clientChangedIds.add(sid);
      }
    }
    const serverDirtyIds = Array.from(
      new Set([...cached.dirtyStudentIds, ...clientChangedIds]),
    );
    if (serverDirtyIds.length > 0 && serverDirtyIds.length <= 60) {
      const patched = patchNotificationCandidatesPayloadStudents({
        entry: cached,
        notification,
        studentIds: serverDirtyIds,
        includeHidden,
        nextVersion: state.version,
      });
      const wanted = new Set(clientChangedIds.size > 0 ? clientChangedIds : serverDirtyIds);
      return {
        kind: 'delta',
        cacheVersion: patched.payload.cacheVersion || state.version,
        deltaSeq: candidatesDeltaSeq,
        changedStudentIds: Array.from(wanted),
        changedRegular: patched.payload.regular.filter((r) => wanted.has(r.studentId)),
        changedArrears: patched.payload.arrears.filter((a) => wanted.has(a.studentId)),
        changedCombined: (patched.payload.combined || []).filter((c) => wanted.has(c.studentId)),
        acknowledgements: patched.payload.acknowledgements || [],
        summary: patched.payload.summary,
        latestReconcileBatch: patched.payload.latestReconcileBatch ?? null,
      };
    }
  }

  const payload = buildNotificationCandidatesPayload(notification, {
    includeHiddenAcknowledgements: includeHidden,
    forceRefresh: opts.forceSync,
  });
  return { kind: 'full', payload };
}

export function buildCombinedCandidatesForStudentIds(
  notification: ExamNotificationRecord,
  studentIds: string[],
): CombinedExamCandidate[] {
  const cleanIds = Array.from(
    new Set((studentIds || []).map((id) => String(id || '').trim()).filter(Boolean)),
  );
  if (cleanIds.length === 0) return [];

  const freshNotif = getExamNotificationById(notification.id) || notification;
  const sharedBase = loadScopedAcademicBase(cleanIds, 'system');
  if (sharedBase.students.length === 0) return [];

  const inputs = loadCandidateInputs(freshNotif.id, sharedBase, cleanIds);
  const computed = buildCandidateListsForNotification({
    notification: freshNotif,
    ...inputs,
  });
  if (computed.regular.length === 0 && computed.arrears.length === 0) {
    return [];
  }

  const paymentWindow = computeNotificationPaymentWindow(freshNotif);
  const stuPh = cleanIds.map(() => '?').join(', ');

  const regRows = db
    .prepare(
      `SELECT * FROM exam_registrations
       WHERE notification_id = ? AND student_id IN (${stuPh})`,
    )
    .all(freshNotif.id, ...cleanIds) as unknown as Array<Record<string, unknown>>;
  const regByKey = new Map<string, Record<string, unknown>>();
  const regStuIdByRegId = new Map<string, string>();
  for (const reg of regRows) {
    const semKey = Number(reg.semester) || 0;
    regByKey.set(`${String(reg.student_id)}|${String(reg.kind)}|${semKey}`, reg);
    if (!regByKey.has(`${String(reg.student_id)}|${String(reg.kind)}`)) {
      regByKey.set(`${String(reg.student_id)}|${String(reg.kind)}`, reg);
    }
    regStuIdByRegId.set(String(reg.id), String(reg.student_id));
  }

  const payRows = db
    .prepare(
      `SELECT efa.id AS allocation_id, efa.registration_id, efa.exam_fee_id, efa.student_id,
              efa.allocated_amount, efa.match_mode,
              efa.needs_confirmation, efa.confirmation_reason, efa.confirmed_by, efa.confirmed_at,
              efa.created_at AS alloc_created_at, efa.updated_at AS alloc_updated_at,
              ef.payment_ref, ef.receipt_no, ef.receipt_date, ef.fee_head, ef.fee_type,
              ef.amount AS total_amount, ef.classification AS fee_classification,
              ef.received_at, ef.synced_at, ef.created_at AS fee_created_at
       FROM exam_fee_allocations efa
       INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
       WHERE efa.notification_id = ?
         AND efa.student_id IN (${stuPh})
         AND efa.status = 'active'
         AND ef.deleted_at IS NULL
         AND COALESCE(ef.classification, '') != 'Ignored'
       ORDER BY ef.receipt_date ASC, efa.created_at ASC`,
    )
    .all(freshNotif.id, ...cleanIds) as unknown as Array<{
      allocation_id: string;
      registration_id: string;
      exam_fee_id: string;
      student_id: string;
      allocated_amount: number;
      match_mode: 'auto' | 'manual';
      needs_confirmation: number;
      confirmation_reason: string;
      confirmed_by: string;
      confirmed_at: string;
      alloc_created_at: string;
      alloc_updated_at: string;
      payment_ref: string;
      receipt_no: string;
      receipt_date: string;
      fee_head: ExamFeeHead;
      fee_type: string;
      total_amount: number;
      fee_classification: string;
      received_at: string;
      synced_at: string;
      fee_created_at: string;
    }>;

  const ackRows = db
    .prepare(
      `SELECT * FROM exam_acknowledgements
       WHERE notification_id = ? AND student_id IN (${stuPh})
       ORDER BY issued_at DESC`,
    )
    .all(freshNotif.id, ...cleanIds) as unknown as Array<Record<string, unknown>>;
  const activeByStudent = new Map<string, ExamAcknowledgementRecord>();
  const latestVoidedByStudent = new Map<string, ExamAcknowledgementRecord>();
  const anyVoidedStuSet = new Set<string>();
  for (const r of ackRows) {
    const ack = serializeAcknowledgementRow(r);
    if (ack.status === 'Issued' && !activeByStudent.has(ack.studentId)) {
      activeByStudent.set(ack.studentId, ack);
    } else if (ack.status === 'Voided') {
      anyVoidedStuSet.add(ack.studentId);
      if (!ack.hiddenAt && !latestVoidedByStudent.has(ack.studentId)) {
        latestVoidedByStudent.set(ack.studentId, ack);
      }
    }
  }

  const txByReg = new Map<string, string[]>();
  const recByReg = new Map<string, string[]>();
  const allocReceiptsByReg = new Map<string, CandidateAllocatedReceiptItem[]>();
  const paidByReg = new Map<string, number>();
  const feeIdsAllocatedHereByStu = new Map<string, Set<string>>();

  for (const p of payRows) {
    const sid = String(p.student_id || '') || regStuIdByRegId.get(p.registration_id) || '';
    if (sid) {
      const fSet = feeIdsAllocatedHereByStu.get(sid) || new Set<string>();
      fSet.add(String(p.exam_fee_id));
      feeIdsAllocatedHereByStu.set(sid, fSet);
    }
    const allocAmt = Number(p.allocated_amount) || 0;
    paidByReg.set(
      p.registration_id,
      Number(((paidByReg.get(p.registration_id) || 0) + allocAmt).toFixed(2)),
    );
    if (p.payment_ref) {
      const list = txByReg.get(p.registration_id) || [];
      if (!list.includes(p.payment_ref)) list.push(p.payment_ref);
      txByReg.set(p.registration_id, list);
    }
    if (p.receipt_no) {
      const list = recByReg.get(p.registration_id) || [];
      if (!list.includes(p.receipt_no)) list.push(p.receipt_no);
      recByReg.set(p.registration_id, list);
    }
    const rList = allocReceiptsByReg.get(p.registration_id) || [];
    rList.push({
      allocationId: String(p.allocation_id),
      examFeeId: String(p.exam_fee_id),
      receiptNo: String(p.receipt_no || ''),
      receiptDate: String(p.receipt_date || ''),
      paymentRef: String(p.payment_ref || ''),
      feeHead: p.fee_head,
      amount: Number(p.total_amount) || 0,
      allocatedAmount: allocAmt,
      matchMode: p.match_mode === 'manual' ? 'manual' : 'auto',
      needsConfirmation: Number(p.needs_confirmation) === 1,
      confirmationReason: String(p.confirmation_reason || ''),
      confirmedBy: String(p.confirmed_by || ''),
      confirmedAt: String(p.confirmed_at || ''),
    });
    allocReceiptsByReg.set(p.registration_id, rList);
  }

  const regAllocatedReceiptsByStudentSem = new Map<string, CandidateAllocatedReceiptItem[]>();
  const suppRegHydrationByStudentSem = new Map<
    string,
    {
      registrationId: string | null;
      feePaid: number;
      status: ExamRegistrationStatus;
      transactionIds: string[];
      receiptNos: string[];
      allocatedReceipts: CandidateAllocatedReceiptItem[];
    }
  >();
  for (const reg of regRows) {
    const regId = String(reg.id);
    const stuId = String(reg.student_id);
    const semKey = Number(reg.semester) || 0;
    if (String(reg.kind) === 'Regular') {
      regAllocatedReceiptsByStudentSem.set(`${stuId}|${semKey}`, allocReceiptsByReg.get(regId) || []);
    } else if (String(reg.kind) === 'Supplementary') {
      const activePaid = paidByReg.get(regId) || 0;
      const activeAck = activeByStudent.get(stuId);
      const derivedStatus = deriveComponentStatusFromAllocations({
        storedStatus: String(reg.status || 'Eligible'),
        feeDue: Number(reg.fee_due) || 0,
        activePaid,
        hasActiveAck: Boolean(activeAck),
        isPartialAck: Boolean(activeAck?.isPartial),
      });
      suppRegHydrationByStudentSem.set(`${stuId}|${semKey}`, {
        registrationId: regId,
        feePaid: activePaid,
        status: derivedStatus,
        transactionIds: txByReg.get(regId) || [],
        receiptNos: recByReg.get(regId) || [],
        allocatedReceipts: allocReceiptsByReg.get(regId) || [],
      });
    }
  }

  const hydrate = (item: ExamCandidateItem): ExamCandidateItem => {
    const activeAck = activeByStudent.get(item.studentId);
    if (item.kind === 'Regular') {
      const semKey = item.regularSemester || 0;
      const reg =
        regByKey.get(`${item.studentId}|Regular|${semKey}`) ||
        regByKey.get(`${item.studentId}|Regular`);
      if (!reg) return item;
      const regId = String(reg.id);
      const activePaid = paidByReg.get(regId) || 0;
      const derivedStatus = deriveComponentStatusFromAllocations({
        storedStatus: String(reg.status || 'Eligible'),
        feeDue: item.feeDue ?? (Number(reg.fee_due) || 0),
        activePaid,
        hasActiveAck: Boolean(activeAck),
        isPartialAck: Boolean(activeAck?.isPartial),
      });
      return {
        ...item,
        registrationId: regId,
        registrationStatus: derivedStatus,
        feePaid: activePaid,
        acknowledgementNo: activeAck?.acknowledgementNo || '',
        transactionIds: txByReg.get(regId) || [],
        receiptNos: recByReg.get(regId) || [],
      };
    }

    const stuSuppRegs = regRows.filter(
      (r) => String(r.student_id) === item.studentId && String(r.kind) === 'Supplementary',
    );
    if (stuSuppRegs.length === 0) return item;
    const firstReg = stuSuppRegs[0];
    const totalPaid = Number(
      stuSuppRegs.reduce((s, r) => s + (paidByReg.get(String(r.id)) || 0), 0).toFixed(2),
    );
    const totalDueSupp = Number(
      stuSuppRegs.reduce((s, r) => s + (Number(r.fee_due) || 0), 0).toFixed(2),
    );
    const allExempt = stuSuppRegs.every((r) => String(r.status) === 'Exempt');
    const allPaid = stuSuppRegs.every((r) => {
      const sStatus = deriveComponentStatusFromAllocations({
        storedStatus: String(r.status || 'Eligible'),
        feeDue: Number(r.fee_due) || 0,
        activePaid: paidByReg.get(String(r.id)) || 0,
        hasActiveAck: Boolean(activeAck),
        isPartialAck: Boolean(activeAck?.isPartial),
      });
      return sStatus === 'Paid' || sStatus === 'Acknowledged' || sStatus === 'Exempt';
    });
    const derivedSuppStatus: ExamRegistrationStatus =
      activeAck && (!activeAck.isPartial || allPaid)
        ? 'Acknowledged'
        : allExempt
          ? 'Exempt'
          : allPaid && totalDueSupp > 0
            ? 'Paid'
            : totalPaid > 0
              ? 'Partially Paid'
              : 'Eligible';

    const txSet = new Set<string>();
    const recSet = new Set<string>();
    for (const sr of stuSuppRegs) {
      const rid = String(sr.id);
      (txByReg.get(rid) || []).forEach((t) => txSet.add(t));
      (recByReg.get(rid) || []).forEach((rn) => recSet.add(rn));
    }
    return {
      ...item,
      registrationId: String(firstReg.id),
      registrationStatus: derivedSuppStatus,
      feePaid: totalPaid,
      acknowledgementNo: activeAck?.acknowledgementNo || '',
      transactionIds: Array.from(txSet),
      receiptNos: Array.from(recSet),
    };
  };

  const stuIdByRoll = new Map<string, string>();
  const stuStatusById = new Map<string, string>();
  for (const st of sharedBase.students) {
    const cr = cleanRollMatch(st.regNo);
    if (cr) stuIdByRoll.set(cr, st.id);
    stuStatusById.set(st.id, st.status);
  }
  const hasMissingOptionalByStu = new Map<string, boolean>();
  for (const rc of computed.regular) {
    if (rc.missingOptionalGroups.length > 0) {
      hasMissingOptionalByStu.set(rc.studentId, true);
    }
  }

  const targetRolls = Array.from(stuIdByRoll.keys());
  const rollPh = targetRolls.map(() => '?').join(', ');
  const stuFeeRows = (
    targetRolls.length > 0
      ? db
          .prepare(
            `SELECT id, matched_student_id, roll_no, fee_head, fee_type, amount, receipt_date, receipt_no
             FROM exam_fees
             WHERE deleted_at IS NULL
               AND classification != 'Ignored'
               AND fee_type != 'Revaluation'
               AND (matched_student_id IN (${stuPh})
                 OR UPPER(REPLACE(roll_no, ' ', '')) IN (${rollPh}))`,
          )
          .all(...cleanIds, ...targetRolls)
      : db
          .prepare(
            `SELECT id, matched_student_id, roll_no, fee_head, fee_type, amount, receipt_date, receipt_no
             FROM exam_fees
             WHERE deleted_at IS NULL
               AND classification != 'Ignored'
               AND fee_type != 'Revaluation'
               AND matched_student_id IN (${stuPh})`,
          )
          .all(...cleanIds)
  ) as unknown as Array<{
    id: string;
    matched_student_id: string;
    roll_no: string;
    fee_head: string;
    fee_type: string;
    amount: number;
    receipt_date: string;
    receipt_no: string;
  }>;

  const usedAllByFee = new Map<string, number>();
  if (stuFeeRows.length > 0) {
    const fIds = stuFeeRows.map((f) => String(f.id));
    const fPh = fIds.map(() => '?').join(', ');
    const usedRows = db
      .prepare(
        `SELECT efa.exam_fee_id, COALESCE(SUM(efa.allocated_amount), 0) AS used_amount
         FROM exam_fee_allocations efa
         INNER JOIN exam_notifications en ON en.id = efa.notification_id
         INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
         WHERE efa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL
           AND efa.exam_fee_id IN (${fPh})
         GROUP BY efa.exam_fee_id`,
      )
      .all(...fIds) as unknown as Array<{ exam_fee_id: string; used_amount: number }>;
    for (const u of usedRows) {
      usedAllByFee.set(String(u.exam_fee_id), Number(u.used_amount) || 0);
    }
  }

  const latestCleanup = getLatestPaymentCleanupReport();
  const persistedCleanupConflictMap = new Map<string, string>();
  const targetSet = new Set(cleanIds);
  if (latestCleanup) {
    for (const c of latestCleanup.issuedAckConflicts) {
      if (
        c.notificationId === freshNotif.id &&
        targetSet.has(c.studentId) &&
        activeByStudent.has(c.studentId)
      ) {
        const msg = `Issued acknowledgement affected by payment cleanup: ${c.receiptNo || c.allocationId} (${c.reason})`;
        const prev = persistedCleanupConflictMap.get(c.studentId);
        persistedCleanupConflictMap.set(c.studentId, prev ? `${prev}; ${msg}` : msg);
      }
    }
  }

  const unresolvedReviewSet = loadUnresolvedReviewStudentSet(cleanIds);
  const autoAckConfig = getAutoIssueAckConfigFromDb();

  const studentOutOfWindowSet = new Set<string>();
  const studentAckConflict = new Map<string, string>();
  for (const p of payRows) {
    if (p.match_mode === 'manual') continue;
    const sid = String(p.student_id);
    const isProtected = activeByStudent.has(sid);
    let invalidReason = '';
    if (String(p.fee_classification || '') === 'Ignored') {
      invalidReason = 'Receipt is marked Ignored';
    } else if (!paymentWindow.isConfigured) {
      invalidReason = 'Notification Apply From payment window is not configured';
    } else if (!isDateInPaymentWindow(String(p.receipt_date || ''), paymentWindow)) {
      invalidReason = `Receipt date ${p.receipt_date || 'missing'} is outside Payment Window (${paymentWindow.applyFrom} to ${paymentWindow.endDate})`;
    }
    if (invalidReason) {
      if (isProtected) {
        if (!studentAckConflict.has(sid)) {
          studentAckConflict.set(sid, `${p.receipt_no || p.exam_fee_id}: ${invalidReason}`);
        }
      } else {
        studentOutOfWindowSet.add(sid);
      }
    }
  }

  const candidateStudentIds = Array.from(
    new Set([
      ...computed.regular.map((c) => c.studentId),
      ...computed.arrears.map((c) => c.studentId),
    ]),
  );

  const studentAttentionMeta = computeStudentAttentionMetaMap({
    notification: freshNotif,
    paymentWindow,
    studentIds: candidateStudentIds,
    regRows,
    paidByReg,
    feeIdsAllocatedHereByStu: feeIdsAllocatedHereByStu,
    payRows,
    regStuIdByRegId,
    activeByStudent,
    anyVoidedStuSet,
    stuStatusById,
    hasMissingOptionalByStu,
    unresolvedReviewSet,
    autoAckConfig,
    stuFeeRows,
    usedAllByFee,
    stuIdByRoll,
    outOfWindowStudentSet: studentOutOfWindowSet,
    persistedCleanupConflictMap,
  });

  for (const sid of candidateStudentIds) {
    const m = studentAttentionMeta.get(sid);
    if (!m) continue;
    const cReason = studentAckConflict.get(sid) || persistedCleanupConflictMap.get(sid) || '';
    if (cReason) {
      m.hasAckConflict = true;
      m.ackConflictReason = cReason;
    }
  }

  const assembled = assembleCombinedCandidates({
    notification: freshNotif,
    regular: computed.regular.map(hydrate),
    arrears: computed.arrears.map(hydrate),
    regAllocatedReceiptsByStudentSem,
    suppRegHydrationByStudentSem,
    acknowledgementsByStudent: activeByStudent,
    voidedAcknowledgementsByStudent: latestVoidedByStudent,
    studentAttentionMeta,
  });

  return assembled.combined;
}

export function buildNotificationCandidatesPayload(
  notification: ExamNotificationRecord,
  opts?: {
    skipAutoSync?: boolean;
    includeHiddenAcknowledgements?: boolean;
    forceRefresh?: boolean;
  },
): ExamNotificationCandidatesResponse {
  const includeHidden = Boolean(opts?.includeHiddenAcknowledgements);
  const cacheKey = `${notification.id}:${includeHidden ? '1' : '0'}`;

  if (!opts?.forceRefresh) {
    const stateBefore = computeCandidatesStateParts(notification.id, includeHidden);
    const cached = candidatesPayloadCache.get(cacheKey);
    if (cached) {
      if (cached.version === stateBefore.version && cached.dirtyStudentIds.size === 0) {
        return cached.payload;
      }
      if (
        cached.structuralVersion === stateBefore.structuralVersion &&
        cached.dirtyStudentIds.size > 0 &&
        cached.dirtyStudentIds.size <= 60
      ) {
        return patchNotificationCandidatesPayloadStudents({
          entry: cached,
          notification,
          studentIds: Array.from(cached.dirtyStudentIds),
          includeHidden,
          nextVersion: stateBefore.version,
        }).payload;
      }
    }
  }

  const rawBase = loadAllStudentsAndResults();
  const catalog = getAllPaperCatalog();
  const batchProgress = ensureBatchSemesterProgressSeeded('system', new Date(), rawBase);
  const sharedBase: PreloadedAcademicBase = { ...rawBase, catalog, batchProgress };

  if (!opts?.skipAutoSync && notification.status !== 'closed') {
    syncRegistrationsAndMatchPayments(notification.id, 'system', {
      pruneOutOfWindow: false,
      preloadedBase: sharedBase,
    });
  }
  const freshNotif = getExamNotificationById(notification.id) || notification;
  const inputs = loadCandidateInputs(freshNotif.id, sharedBase);
  const paymentWindow = computeNotificationPaymentWindow(freshNotif);

  const computed = buildCandidateListsForNotification({
    notification: freshNotif,
    ...inputs,
  });

  // Read-only reconcile evaluation reusing already loaded inputs & computed candidate lists
  const reconcilePlan = computeNotificationReconcilePlan(freshNotif.id, sharedBase, {
    notification: freshNotif,
    inputs,
    computed,
  });

  const regRows = db
    .prepare('SELECT * FROM exam_registrations WHERE notification_id = ?')
    .all(freshNotif.id) as unknown as Array<Record<string, unknown>>;
  const regByKey = new Map<string, Record<string, unknown>>();
  for (const reg of regRows) {
    const semKey = Number(reg.semester) || 0;
    regByKey.set(`${String(reg.student_id)}|${String(reg.kind)}|${semKey}`, reg);
    if (!regByKey.has(`${String(reg.student_id)}|${String(reg.kind)}`)) {
      regByKey.set(`${String(reg.student_id)}|${String(reg.kind)}`, reg);
    }
  }

  const payRows = db
    .prepare(
      `SELECT efa.id AS allocation_id, efa.registration_id, efa.exam_fee_id, efa.student_id,
              efa.allocated_amount, efa.match_mode,
              efa.needs_confirmation, efa.confirmation_reason, efa.confirmed_by, efa.confirmed_at,
              efa.created_at AS alloc_created_at, efa.updated_at AS alloc_updated_at,
              ef.payment_ref, ef.receipt_no, ef.receipt_date, ef.fee_head, ef.fee_type,
              ef.amount AS total_amount, ef.received_at, ef.synced_at, ef.created_at AS fee_created_at
       FROM exam_fee_allocations efa
       INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
       WHERE efa.notification_id = ?
         AND efa.status = 'active'
         AND ef.deleted_at IS NULL
         AND COALESCE(ef.classification, '') != 'Ignored'
       ORDER BY ef.receipt_date ASC, efa.created_at ASC`,
    )
    .all(freshNotif.id) as unknown as Array<{
      allocation_id: string;
      registration_id: string;
      exam_fee_id: string;
      student_id: string;
      allocated_amount: number;
      match_mode: 'auto' | 'manual';
      needs_confirmation: number;
      confirmation_reason: string;
      confirmed_by: string;
      confirmed_at: string;
      alloc_created_at: string;
      alloc_updated_at: string;
      payment_ref: string;
      receipt_no: string;
      receipt_date: string;
      fee_head: ExamFeeHead;
      fee_type: string;
      total_amount: number;
      received_at: string;
      synced_at: string;
      fee_created_at: string;
    }>;
  const txByReg = new Map<string, string[]>();
  const recByReg = new Map<string, string[]>();
  const allocReceiptsByReg = new Map<string, CandidateAllocatedReceiptItem[]>();
  const paidByReg = new Map<string, number>();
  const feeIdsAllocatedToThisNotifByStu = new Map<string, Set<string>>();

  const regStuIdByRegId = new Map<string, string>();
  for (const r of regRows) {
    regStuIdByRegId.set(String(r.id), String(r.student_id));
  }

  for (const p of payRows) {
    const stuId = String(p.student_id || '') || regStuIdByRegId.get(p.registration_id);
    if (stuId) {
      const fSet = feeIdsAllocatedToThisNotifByStu.get(stuId) || new Set<string>();
      fSet.add(String(p.exam_fee_id));
      feeIdsAllocatedToThisNotifByStu.set(stuId, fSet);
    }
    const allocAmt = Number(p.allocated_amount) || 0;
    paidByReg.set(
      p.registration_id,
      Number(((paidByReg.get(p.registration_id) || 0) + allocAmt).toFixed(2)),
    );
    if (p.payment_ref) {
      const list = txByReg.get(p.registration_id) || [];
      if (!list.includes(p.payment_ref)) list.push(p.payment_ref);
      txByReg.set(p.registration_id, list);
    }
    if (p.receipt_no) {
      const list = recByReg.get(p.registration_id) || [];
      if (!list.includes(p.receipt_no)) list.push(p.receipt_no);
      recByReg.set(p.registration_id, list);
    }
    const rList = allocReceiptsByReg.get(p.registration_id) || [];
    rList.push({
      allocationId: String(p.allocation_id),
      examFeeId: String(p.exam_fee_id),
      receiptNo: String(p.receipt_no || ''),
      receiptDate: String(p.receipt_date || ''),
      paymentRef: String(p.payment_ref || ''),
      feeHead: p.fee_head,
      amount: Number(p.total_amount) || 0,
      allocatedAmount: allocAmt,
      matchMode: p.match_mode === 'manual' ? 'manual' : 'auto',
      needsConfirmation: Number(p.needs_confirmation) === 1,
      confirmationReason: String(p.confirmation_reason || ''),
      confirmedBy: String(p.confirmed_by || ''),
      confirmedAt: String(p.confirmed_at || ''),
    });
    allocReceiptsByReg.set(p.registration_id, rList);
  }

  const {
    all: allAcknowledgements,
    visible: visibleAcknowledgements,
    activeByStudent,
    latestVoidedByStudent,
  } = loadAcknowledgementsForNotification(freshNotif.id);
  const acknowledgements = opts?.includeHiddenAcknowledgements
    ? allAcknowledgements
    : visibleAcknowledgements;

  const regAllocatedReceiptsByStudentSem = new Map<string, CandidateAllocatedReceiptItem[]>();
  for (const reg of regRows) {
    if (String(reg.kind) !== 'Regular') continue;
    const regId = String(reg.id);
    const semKey = Number(reg.semester) || 0;
    regAllocatedReceiptsByStudentSem.set(
      `${String(reg.student_id)}|${semKey}`,
      allocReceiptsByReg.get(regId) || [],
    );
  }

  const suppRegHydrationByStudentSem = new Map<
    string,
    {
      registrationId: string | null;
      feePaid: number;
      status: ExamRegistrationStatus;
      transactionIds: string[];
      receiptNos: string[];
      allocatedReceipts: CandidateAllocatedReceiptItem[];
    }
  >();
  for (const reg of regRows) {
    if (String(reg.kind) !== 'Supplementary') continue;
    const regId = String(reg.id);
    const stuId = String(reg.student_id);
    const semKey = Number(reg.semester) || 0;
    const activePaid = paidByReg.get(regId) || 0;
    const activeAck = activeByStudent.get(stuId);
    const derivedStatus = deriveComponentStatusFromAllocations({
      storedStatus: String(reg.status || 'Eligible'),
      feeDue: Number(reg.fee_due) || 0,
      activePaid,
      hasActiveAck: Boolean(activeAck),
      isPartialAck: Boolean(activeAck?.isPartial),
    });
    suppRegHydrationByStudentSem.set(`${stuId}|${semKey}`, {
      registrationId: regId,
      feePaid: activePaid,
      status: derivedStatus,
      transactionIds: txByReg.get(regId) || [],
      receiptNos: recByReg.get(regId) || [],
      allocatedReceipts: allocReceiptsByReg.get(regId) || [],
    });
  }

  const hydrate = (item: ExamCandidateItem): ExamCandidateItem => {
    const activeAck = activeByStudent.get(item.studentId);
    if (item.kind === 'Regular') {
      const semKey = item.regularSemester || 0;
      const reg =
        regByKey.get(`${item.studentId}|Regular|${semKey}`) ||
        regByKey.get(`${item.studentId}|Regular`);
      if (!reg) return item;
      const regId = String(reg.id);
      const activePaid = paidByReg.get(regId) || 0;
      const derivedStatus = deriveComponentStatusFromAllocations({
        storedStatus: String(reg.status || 'Eligible'),
        feeDue: item.feeDue ?? (Number(reg.fee_due) || 0),
        activePaid,
        hasActiveAck: Boolean(activeAck),
        isPartialAck: Boolean(activeAck?.isPartial),
      });
      return {
        ...item,
        registrationId: regId,
        registrationStatus: derivedStatus,
        feePaid: activePaid,
        acknowledgementNo: activeAck?.acknowledgementNo || '',
        transactionIds: txByReg.get(regId) || [],
        receiptNos: recByReg.get(regId) || [],
      };
    }

    // Supplementary: sum strictly across active allocations on per-semester registration rows
    const stuSuppRegs = regRows.filter(
      (r) => String(r.student_id) === item.studentId && String(r.kind) === 'Supplementary',
    );
    if (stuSuppRegs.length === 0) return item;
    const firstReg = stuSuppRegs[0];
    const totalPaid = Number(
      stuSuppRegs.reduce((s, r) => s + (paidByReg.get(String(r.id)) || 0), 0).toFixed(2),
    );
    const totalDueSupp = Number(
      stuSuppRegs.reduce((s, r) => s + (Number(r.fee_due) || 0), 0).toFixed(2),
    );
    const allExempt = stuSuppRegs.every((r) => String(r.status) === 'Exempt');
    const allPaid =
      stuSuppRegs.every((r) => {
        const sStatus = deriveComponentStatusFromAllocations({
          storedStatus: String(r.status || 'Eligible'),
          feeDue: Number(r.fee_due) || 0,
          activePaid: paidByReg.get(String(r.id)) || 0,
          hasActiveAck: Boolean(activeAck),
          isPartialAck: Boolean(activeAck?.isPartial),
        });
        return sStatus === 'Paid' || sStatus === 'Acknowledged' || sStatus === 'Exempt';
      });
    const derivedSuppStatus: ExamRegistrationStatus =
      activeAck && (!activeAck.isPartial || allPaid)
        ? 'Acknowledged'
        : allExempt
          ? 'Exempt'
          : allPaid && totalDueSupp > 0
            ? 'Paid'
            : totalPaid > 0
              ? 'Partially Paid'
              : 'Eligible';

    const txSet = new Set<string>();
    const recSet = new Set<string>();
    for (const sr of stuSuppRegs) {
      const rid = String(sr.id);
      (txByReg.get(rid) || []).forEach((t) => txSet.add(t));
      (recByReg.get(rid) || []).forEach((rn) => recSet.add(rn));
    }
    return {
      ...item,
      registrationId: String(firstReg.id),
      registrationStatus: derivedSuppStatus,
      feePaid: totalPaid,
      acknowledgementNo: activeAck?.acknowledgementNo || '',
      transactionIds: Array.from(txSet),
      receiptNos: Array.from(recSet),
    };
  };

  // Compute Attention Metadata per candidate student (surplus, cross-type suggestions, confirmation flags, auto-ack holds, conflicts)
  const stuIdByRoll = new Map<string, string>();
  const stuStatusById = new Map<string, string>();
  for (const st of inputs.students) {
    const cr = cleanRollMatch(st.regNo);
    if (cr) stuIdByRoll.set(cr, st.id);
    stuStatusById.set(st.id, st.status);
  }
  const hasMissingOptionalByStu = new Map<string, boolean>();
  for (const rc of computed.regular) {
    if (rc.missingOptionalGroups.length > 0) {
      hasMissingOptionalByStu.set(rc.studentId, true);
    }
  }

  const totalUsedAllNotifsRows = db
    .prepare(
      `SELECT efa.exam_fee_id, COALESCE(SUM(efa.allocated_amount), 0) AS used_amount
       FROM exam_fee_allocations efa
       INNER JOIN exam_notifications en ON en.id = efa.notification_id
       INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
       WHERE efa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL
       GROUP BY efa.exam_fee_id`,
    )
    .all() as unknown as Array<{ exam_fee_id: string; used_amount: number }>;
  const usedAllByFee = new Map<string, number>();
  for (const u of totalUsedAllNotifsRows) {
    usedAllByFee.set(String(u.exam_fee_id), Number(u.used_amount) || 0);
  }

  const allActiveFees = db
    .prepare(
      `SELECT id, matched_student_id, roll_no, fee_head, fee_type, amount, receipt_date, receipt_no
       FROM exam_fees
       WHERE deleted_at IS NULL AND classification != 'Ignored' AND fee_type != 'Revaluation'`,
    )
    .all() as unknown as Array<{
      id: string;
      matched_student_id: string;
      roll_no: string;
      fee_head: string;
      fee_type: string;
      amount: number;
      receipt_date: string;
      receipt_no: string;
    }>;

  // Include persisted startup cleanup Issued Ack conflicts so staff can resolve them anytime
  const persistedCleanupConflictMap = new Map<string, string>();
  const latestCleanup = getLatestPaymentCleanupReport();
  if (latestCleanup) {
    for (const c of latestCleanup.issuedAckConflicts) {
      if (c.notificationId === freshNotif.id && activeByStudent.has(c.studentId)) {
        const msg = `Issued acknowledgement affected by payment cleanup: ${c.receiptNo || c.allocationId} (${c.reason})`;
        const existingMsg = persistedCleanupConflictMap.get(c.studentId);
        persistedCleanupConflictMap.set(
          c.studentId,
          existingMsg ? `${existingMsg}; ${msg}` : msg,
        );
      }
    }
  }

  const candidateStudentIds = Array.from(
    new Set([
      ...computed.regular.map((c) => c.studentId),
      ...computed.arrears.map((c) => c.studentId),
    ]),
  );
  const voidedStuRows = db
    .prepare(
      `SELECT DISTINCT student_id FROM exam_acknowledgements
       WHERE notification_id = ? AND status = 'Voided'`,
    )
    .all(freshNotif.id) as unknown as Array<{ student_id: string }>;
  const anyVoidedStuSet = new Set(voidedStuRows.map((r) => String(r.student_id)));
  const unresolvedReviewSet = loadUnresolvedReviewStudentSet(candidateStudentIds);
  const autoAckConfig = getAutoIssueAckConfigFromDb();

  const studentAttentionMeta = computeStudentAttentionMetaMap({
    notification: freshNotif,
    paymentWindow,
    studentIds: candidateStudentIds,
    regRows,
    paidByReg,
    feeIdsAllocatedHereByStu: feeIdsAllocatedToThisNotifByStu,
    payRows,
    regStuIdByRegId,
    activeByStudent,
    anyVoidedStuSet,
    stuStatusById,
    hasMissingOptionalByStu,
    unresolvedReviewSet,
    autoAckConfig,
    stuFeeRows: allActiveFees,
    usedAllByFee,
    stuIdByRoll,
    reconcilePlan,
    persistedCleanupConflictMap,
  });

  const assembled = assembleCombinedCandidates({
    notification: freshNotif,
    regular: computed.regular.map(hydrate),
    arrears: computed.arrears.map(hydrate),
    regAllocatedReceiptsByStudentSem,
    suppRegHydrationByStudentSem,
    acknowledgementsByStudent: activeByStudent,
    voidedAcknowledgementsByStudent: latestVoidedByStudent,
    studentAttentionMeta,
  });

  const missingApplyFromWarning = !String(freshNotif.applyFrom || '').trim() || !paymentWindow.isConfigured;
  const latestReconcileBatch = getLatestReconcileBatchForNotification(freshNotif.id);

  const stateAfter = computeCandidatesStateParts(freshNotif.id, includeHidden);
  const payload: ExamNotificationCandidatesResponse = {
    notification: freshNotif,
    regular: assembled.regular,
    arrears: assembled.arrears,
    combined: assembled.combined,
    acknowledgements,
    missingApplyFromWarning,
    latestReconcileBatch,
    cacheVersion: stateAfter.version,
    deltaSeq: candidatesDeltaSeq,
    summary: computeCandidatesSummaryFromLists({
      freshNotif,
      regular: assembled.regular,
      arrears: assembled.arrears,
      combined: assembled.combined,
      allAcknowledgements,
      visibleAcknowledgements,
      activeByStudent,
      paymentWindow,
    }),
  };

  if (candidatesPayloadCache.size >= 30) {
    const firstKey = candidatesPayloadCache.keys().next().value;
    if (firstKey) candidatesPayloadCache.delete(firstKey);
  }
  candidatesPayloadCache.set(cacheKey, {
    version: stateAfter.version,
    structuralVersion: stateAfter.structuralVersion,
    deltaSeq: candidatesDeltaSeq,
    dirtyStudentIds: new Set<string>(),
    payload,
  });
  return payload;
}

function computeAdvanceCandidatesForNotification(
  notification: ExamNotificationRecord,
): BatchAdvanceCandidate[] {
  const payload = buildNotificationCandidatesPayload(notification);
  const batchProgress = ensureBatchSemesterProgressSeeded('system');
  const bpMap = new Map<string, BatchSemesterProgressRecord>();
  for (const bp of batchProgress) {
    bpMap.set(`${bp.courseKey}|${bp.batch}`, bp);
  }

  const counts = new Map<string, number>();
  for (const c of payload.regular) {
    const key = `${c.courseKey}|${c.batch}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  const candidates: BatchAdvanceCandidate[] = [];
  for (const [key, studentCount] of counts.entries()) {
    const bp = bpMap.get(key);
    if (!bp || bp.currentSemester <= 0) continue;
    const maxSemester = bp.courseKey === 'BALLB' ? 10 : 6;
    const notifSems = notification.semestersByProgramme[bp.courseKey] || [];
    if (!notifSems.includes(bp.currentSemester)) continue;
    const nextSemester = bp.currentSemester >= maxSemester ? 0 : bp.currentSemester + 1;
    candidates.push({
      id: bp.id,
      programme: bp.programme,
      courseKey: bp.courseKey,
      batch: bp.batch,
      currentSemester: bp.currentSemester,
      nextSemester,
      maxSemester,
      canAdvance: bp.currentSemester > 0,
      studentCount,
    });
  }

  return candidates.sort(
    (a, b) => a.courseKey.localeCompare(b.courseKey) || b.batch.localeCompare(a.batch),
  );
}

export function validateOptionalPapersAgainstCatalog(
  optionalPapersByTarget: Record<string, string>,
  catalog: PaperCatalogRecord[],
): { ok: true } | { ok: false; error: string } {
  for (const [targetKey, rawCode] of Object.entries(optionalPapersByTarget)) {
    const m = /^(LLB|BALLB|BBALLB):(\d{1,2})$/i.exec(targetKey.trim());
    if (!m) {
      return { ok: false, error: `Invalid optional paper target key "${targetKey}".` };
    }
    const prog = m[1].toUpperCase();
    const effCourseKey = prog === 'LLB' ? 'LLB' : 'BALLB';
    const sem = Number(m[2]);
    const code = rawCode.trim().toUpperCase();
    const matched = catalog.find(
      (p) =>
        p.courseKey === effCourseKey &&
        p.semester === sem &&
        p.paperType === 'optional' &&
        p.paperCode.toUpperCase() === code,
    );
    if (!matched) {
      return {
        ok: false,
        error: `Paper "${code}" is not a valid optional paper for ${prog} Semester ${sem}.`,
      };
    }
  }
  return { ok: true };
}

function findActiveAcknowledgementsAffectedByOptionalChange(
  notificationId: string,
  changedTargets: Array<{ progKey: NotificationProgrammeKey; semester: number }>,
): ExamAcknowledgementRecord[] {
  if (changedTargets.length === 0) return [];
  const { all } = loadAcknowledgementsForNotification(notificationId);
  const issued = all.filter((a) => a.status === 'Issued');
  if (issued.length === 0) return [];

  const stuRows = db
    .prepare('SELECT id, data_json FROM students WHERE deleted = 0')
    .all() as unknown as Array<{ id: string; data_json: string }>;
  const stuMap = new Map<string, StudentRecord>();
  for (const r of stuRows) {
    try {
      stuMap.set(String(r.id), JSON.parse(r.data_json) as StudentRecord);
    } catch {
      // ignore invalid
    }
  }

  return issued.filter((ack) => {
    const stu = stuMap.get(ack.studentId);
    const stuProg = stu ? notificationProgrammeKeyOf(stu.course, stu.regNo) : null;
    const stuCourseKey = stu ? courseKeyOf(stu.course, stu.regNo) : null;
    return changedTargets.some((t) => {
      const progMatches =
        !stu || stuProg === t.progKey || stuCourseKey === t.progKey;
      if (!progMatches) return false;
      const inRegular = ack.regularSummary.some((rs) => rs.semester === t.semester);
      const inOptSummary = ack.optionalSummary.some((os) => os.semester === t.semester);
      const inFallbackSupp = ack.supplementarySummary.some(
        (ss) =>
          ss.semester === t.semester &&
          ss.papers.some(
            (p) =>
              p.paperType === 'optional' &&
              p.optionalResolutionSource === 'notification_fallback',
          ),
      );
      return inRegular || inOptSummary || inFallbackSupp;
    });
  });
}

function generateAcknowledgementNumber(): string {
  const year = new Date().getFullYear();
  const countRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM exam_acknowledgements')
    .get() as unknown as { cnt: number };
  const nextSeq = (Number(countRow?.cnt) || 0) + 1;
  const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `RGIL/ACK/${year}/${String(nextSeq).padStart(4, '0')}-${suffix}`;
}

export function issueNotificationAcknowledgement(params: {
  notificationId: string;
  studentId: string;
  partial?: boolean;
  reason?: string;
  replacesAckId?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
  skipSync?: boolean;
  precomputedCombined?: CombinedExamCandidate;
  suppressLiveEvent?: boolean;
}): ExamAcknowledgementRecord {
  const {
    notificationId,
    studentId,
    partial = false,
    reason = '',
    replacesAckId = '',
    actor,
    ipAddress = null,
    skipSync = false,
    precomputedCombined,
    suppressLiveEvent = false,
  } = params;

  const notif = getExamNotificationById(notificationId);
  if (!notif) {
    throw new Error('NOT_FOUND: Exam notification not found.');
  }

  let resolvedReplacesAckId = '';
  let resolvedReplacesAckNo = '';
  const cleanReplacesAckId = safeTruncate(replacesAckId, 100);
  if (cleanReplacesAckId) {
    const voidedTarget = db
      .prepare(
        `SELECT id, acknowledgement_no, status
         FROM exam_acknowledgements
         WHERE id = ? AND notification_id = ? AND student_id = ?`,
      )
      .get(cleanReplacesAckId, notificationId, studentId) as unknown as
      | { id: string; acknowledgement_no: string; status: string }
      | undefined;
    if (!voidedTarget) {
      throw new Error('NOT_FOUND: Replaced acknowledgement record not found for this student.');
    }
    if (voidedTarget.status !== 'Voided') {
      throw new Error('BAD_REQUEST: Only a Voided acknowledgement can be explicitly reissued.');
    }
    resolvedReplacesAckId = String(voidedTarget.id);
    resolvedReplacesAckNo = String(voidedTarget.acknowledgement_no || '');
  }

  if (!skipSync && !precomputedCombined && notif.status === 'open') {
    const hasRegs = db
      .prepare('SELECT 1 FROM exam_registrations WHERE notification_id = ? LIMIT 1')
      .get(notificationId);
    if (hasRegs) {
      matchFeesFastIntoExistingRegistrations({
        notification: notif,
        studentIds: [studentId],
        actorUsername: actor.username,
        skipAutoIssue: true,
        suppressLiveEvent: true,
      });
    } else {
      syncRegistrationsAndMatchPayments(notificationId, actor.username);
    }
  }
  const combined =
    precomputedCombined ||
    buildCombinedCandidatesForStudentIds(notif, [studentId]).find(
      (c) => c.studentId === studentId,
    );
  if (!combined) {
    throw new Error('NOT_FOUND: Student is not an eligible candidate in this notification.');
  }

  const activeSuppComponents = combined.supplementaryComponents.filter(
    (sc) => sc.selectedPaperCodes.length > 0,
  );
  if (!combined.regularComponent && activeSuppComponents.length === 0) {
    throw new Error(
      'BAD_REQUEST: Student has no active Regular component or selected Supplementary papers.',
    );
  }
  if (
    (combined.regularComponent && combined.regularComponent.registrationStatus === 'Withdrawn') &&
    activeSuppComponents.every((sc) => sc.registrationStatus === 'Withdrawn')
  ) {
    throw new Error('BAD_REQUEST: Cannot issue acknowledgement for a withdrawn registration.');
  }

  const componentsPaid =
    (!combined.regularComponent || isComponentPaidStatus(combined.regularComponent.registrationStatus)) &&
    activeSuppComponents.every((sc) => isComponentPaidStatus(sc.registrationStatus));

  const cleanReason = safeTruncate(reason, 250);
  if (!componentsPaid) {
    if (!partial) {
      throw new Error(
        'BAD_REQUEST: Cannot issue acknowledgement while one or more components are unpaid. Receive remaining fee or use Issue Partial Acknowledgement with a mandatory reason.',
      );
    }
    if (!cleanReason) {
      throw new Error(
        'BAD_REQUEST: A mandatory reason is required when issuing a partial acknowledgement.',
      );
    }
  }

  const isPartial = !componentsPaid && partial;
  const regularSummary: ExamAcknowledgementRecord['regularSummary'] = combined.regularComponent
    ? (() => {
        const regOpt = combined.regularComponent.papers.find(
          (p) => p.paperType === 'optional' || p.optionalGroup,
        );
        return [
          {
            semester: combined.regularComponent.semester,
            feeDue: combined.regularComponent.feeDue,
            feePaid: combined.regularComponent.feePaid,
            status: combined.regularComponent.registrationStatus,
            papers: combined.regularComponent.papers,
            optionalPaperCode: regOpt?.paperCode,
            optionalPaperName: regOpt?.paperName,
            transactionIds: combined.regularComponent.transactionIds,
            receiptNos: combined.regularComponent.receiptNos,
          },
        ];
      })()
    : [];
  const supplementarySummary: ExamAcknowledgementRecord['supplementarySummary'] = activeSuppComponents.map(
    (sc) => ({
      semester: sc.semester,
      feeDue: sc.feeDue,
      feePaid: sc.feePaid,
      status: sc.registrationStatus,
      appliedRule: sc.breakdown?.appliedRule || '',
      papers: sc.papers.filter((p) => p.selected !== false),
      transactionIds: sc.transactionIds,
      receiptNos: sc.receiptNos,
    }),
  );

  const optionalSummary: ExamAcknowledgementRecord['optionalSummary'] = [];
  if (combined.regularComponent) {
    for (const p of combined.regularComponent.papers) {
      if (p.paperType === 'optional' || p.optionalGroup) {
        optionalSummary.push({
          kind: 'Regular',
          semester: combined.regularComponent.semester,
          optionalGroup: p.optionalGroup,
          paperCode: p.paperCode,
          paperName: p.paperName,
          source: p.optionalResolutionSource || 'notification_session',
          needsVerification: Boolean(p.needsVerification),
        });
      }
    }
  }
  for (const sc of supplementarySummary) {
    for (const p of sc.papers) {
      if (p.paperType === 'optional' || p.optionalGroup) {
        optionalSummary.push({
          kind: 'Supplementary',
          semester: sc.semester,
          optionalGroup: p.optionalGroup,
          paperCode: p.paperCode,
          paperName: p.paperName,
          source: p.optionalResolutionSource || 'result_history',
          needsVerification: Boolean(p.needsVerification),
        });
      }
    }
  }

  const txIds = Array.from(
    new Set([
      ...(combined.regularComponent?.transactionIds || []),
      ...activeSuppComponents.flatMap((sc) => sc.transactionIds),
    ]),
  );
  const receiptNos = Array.from(
    new Set([
      ...(combined.regularComponent?.receiptNos || []),
      ...activeSuppComponents.flatMap((sc) => sc.receiptNos),
    ]),
  );

  const ackId = `ack_${crypto.randomUUID()}`;
  const verificationToken = crypto.randomBytes(6).toString('hex').toUpperCase();
  const nowIso = new Date().toISOString();
  let ackNo = '';

  runInTransaction(() => {
    const existingActive = db
      .prepare(
        `SELECT id FROM exam_acknowledgements
         WHERE notification_id = ? AND student_id = ? AND status = 'Issued'
         LIMIT 1`,
      )
      .get(notificationId, studentId) as unknown as { id: string } | undefined;
    if (existingActive) {
      throw new Error(
        'CONFLICT: An active acknowledgement is already issued for this student. Void and reissue if changes are needed.',
      );
    }

    ackNo = generateAcknowledgementNumber();

    try {
      db.prepare(
        `INSERT INTO exam_acknowledgements (
          id, notification_id, student_id, roll_no, acknowledgement_no, verification_token,
          is_partial, partial_reason,
          regular_summary_json, supplementary_summary_json, optional_summary_json,
          transaction_ids_json, receipt_nos_json,
          total_fee_due, total_fee_paid, status, issued_by, issued_at,
          replaces_ack_id, replaces_ack_no
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Issued', ?, ?, ?, ?)`,
      ).run(
        ackId,
        notificationId,
        studentId,
        combined.regNo,
        ackNo,
        verificationToken,
        isPartial ? 1 : 0,
        isPartial ? cleanReason : '',
        JSON.stringify(regularSummary),
        JSON.stringify(supplementarySummary),
        JSON.stringify(optionalSummary),
        JSON.stringify(txIds),
        JSON.stringify(receiptNos),
        combined.feeDue,
        combined.feePaid,
        actor.username,
        nowIso,
        resolvedReplacesAckId,
        resolvedReplacesAckNo,
      );
    } catch (insertErr) {
      const msg = insertErr instanceof Error ? insertErr.message : String(insertErr);
      if (msg.includes('UNIQUE constraint failed') || msg.includes('SQLITE_CONSTRAINT')) {
        throw new Error(
          'CONFLICT: An active acknowledgement is already issued for this student. Void and reissue if changes are needed.',
        );
      }
      throw insertErr;
    }

    const regRows = db
      .prepare(
        `SELECT er.id, er.kind, er.fee_due, er.status,
                COALESCE((
                  SELECT SUM(efa.allocated_amount)
                  FROM exam_fee_allocations efa
                  INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
                  WHERE efa.registration_id = er.id
                    AND efa.status = 'active'
                    AND ef.deleted_at IS NULL
                    AND ef.fee_type != 'Revaluation'
                    AND COALESCE(ef.classification, '') != 'Ignored'
                ), 0) AS active_paid
         FROM exam_registrations er
         WHERE er.notification_id = ? AND er.student_id = ?`,
      )
      .all(notificationId, studentId) as unknown as Array<{
        id: string;
        kind: string;
        fee_due: number;
        status: string;
        active_paid: number;
      }>;
    const updReg = db.prepare(
      `UPDATE exam_registrations
       SET acknowledgement_no = ?,
           verification_token = ?,
           issued_at = ?,
           issued_by = ?,
           voided_at = '',
           voided_by = '',
           void_reason = '',
           fee_paid = ?,
           status = ?,
           updated_at = ?
       WHERE id = ?`,
    );
    for (const r of regRows) {
      if (r.status === 'Withdrawn') continue;
      const activePaid = Number((Number(r.active_paid) || 0).toFixed(2));
      const due = Number(r.fee_due) || 0;
      const compPaid =
        r.status === 'Exempt' ||
        (due > 0 && activePaid >= due) ||
        (due === 0 && activePaid > 0);
      const nextRegStatus =
        r.status === 'Exempt'
          ? 'Exempt'
          : !isPartial || compPaid
            ? 'Acknowledged'
            : activePaid > 0
              ? 'Partially Paid'
              : 'Eligible';
      updReg.run(
        ackNo,
        verificationToken,
        nowIso,
        actor.username,
        activePaid,
        nextRegStatus,
        nowIso,
        r.id,
      );
    }
  });

  const savedRow = db
    .prepare('SELECT * FROM exam_acknowledgements WHERE id = ?')
    .get(ackId) as unknown as Record<string, unknown>;
  const ack = serializeAcknowledgementRow(savedRow);

  writeAuditLog({
    actorId: actor.id,
    actorUsername: actor.username,
    actorRole: actor.role,
    action: isPartial ? 'EXAM_PARTIAL_ACKNOWLEDGEMENT_ISSUED' : 'EXAM_ACKNOWLEDGEMENT_ISSUED',
    target: `${notificationId}:${combined.regNo}`,
    details: `Issued ${isPartial ? 'partial ' : ''}acknowledgement ${ackNo} for ${combined.fullName} (${combined.regNo})`,
    after: ack,
    reason: isPartial ? cleanReason : cleanReason || undefined,
    ipAddress,
  });
  recordNotificationPaymentDelta(notificationId, [studentId]);
  if (!suppressLiveEvent) {
    publishExamLiveEvent({
      type: 'ack_issued',
      notificationId,
      studentIds: [studentId],
    });
  }

  return ack;
}

export function voidNotificationAcknowledgement(params: {
  notificationId: string;
  ackId: string;
  reason: string;
  reissue?: boolean;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  voided: ExamAcknowledgementRecord;
  reissued: ExamAcknowledgementRecord | null;
} {
  const { notificationId, ackId, reason, reissue = false, actor, ipAddress = null } = params;
  const cleanReason = safeTruncate(reason, 250);
  if (!cleanReason) {
    throw new Error('BAD_REQUEST: A mandatory reason is required to void an acknowledgement.');
  }

  const row = db
    .prepare('SELECT * FROM exam_acknowledgements WHERE id = ? AND notification_id = ?')
    .get(ackId, notificationId) as unknown as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error('NOT_FOUND: Acknowledgement record not found.');
  }
  const before = serializeAcknowledgementRow(row);
  if (before.status === 'Voided') {
    throw new Error('BAD_REQUEST: This acknowledgement is already voided.');
  }

  const nowIso = new Date().toISOString();
  runInTransaction(() => {
    db.prepare(
      `UPDATE exam_acknowledgements
       SET status = 'Voided',
           voided_by = ?,
           voided_at = ?,
           void_reason = ?
       WHERE id = ?`,
    ).run(actor.username, nowIso, cleanReason, ackId);

    db.prepare(
      `UPDATE exam_registrations
       SET voided_at = ?,
           voided_by = ?,
           void_reason = ?,
           acknowledgement_no = '',
           verification_token = '',
           updated_at = ?
       WHERE notification_id = ? AND student_id = ?`,
    ).run(nowIso, actor.username, cleanReason, nowIso, notificationId, before.studentId);

    recalculateNotificationRegistrationsFromAllocations(notificationId, [before.studentId], nowIso);
  });

  syncRegistrationsAndMatchPayments(notificationId, actor.username);

  const voidedRow = db
    .prepare('SELECT * FROM exam_acknowledgements WHERE id = ?')
    .get(ackId) as unknown as Record<string, unknown>;
  const voided = serializeAcknowledgementRow(voidedRow);

  writeAuditLog({
    actorId: actor.id,
    actorUsername: actor.username,
    actorRole: actor.role,
    action: 'EXAM_ACKNOWLEDGEMENT_VOIDED',
    target: `${notificationId}:${before.rollNo}`,
    details: `Voided acknowledgement ${before.acknowledgementNo} (${before.rollNo})`,
    before,
    after: voided,
    reason: cleanReason,
    ipAddress,
  });

  let reissued: ExamAcknowledgementRecord | null = null;
  if (reissue) {
    reissued = issueNotificationAcknowledgement({
      notificationId,
      studentId: before.studentId,
      partial: before.isPartial,
      reason: before.isPartial ? before.partialReason || cleanReason : cleanReason,
      replacesAckId: before.id,
      actor,
      ipAddress,
      skipSync: true,
    });
    writeAuditLog({
      actorId: actor.id,
      actorUsername: actor.username,
      actorRole: actor.role,
      action: 'EXAM_ACKNOWLEDGEMENT_REISSUED',
      target: `${notificationId}:${before.rollNo}`,
      details: `Reissued acknowledgement ${reissued.acknowledgementNo} replacing voided ${before.acknowledgementNo}`,
      before: voided,
      after: reissued,
      reason: cleanReason,
      ipAddress,
    });
  }

  recordNotificationPaymentDelta(notificationId, [before.studentId]);
  if (!reissue) {
    publishExamLiveEvent({
      type: 'ack_voided',
      notificationId,
      studentIds: [before.studentId],
    });
  }

  return { voided, reissued };
}

export function reissueAcknowledgementWithRegNo(params: {
  notificationId: string;
  ackId: string;
  reason: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  voided: ExamAcknowledgementRecord;
  reissued: ExamAcknowledgementRecord;
} {
  const cleanReason = safeTruncate(params.reason, 250);
  if (!cleanReason) {
    throw new Error(
      'BAD_REQUEST: A mandatory reason is required to reissue an acknowledgement with Register Number.',
    );
  }
  const row = db
    .prepare('SELECT * FROM exam_acknowledgements WHERE id = ? AND notification_id = ?')
    .get(params.ackId, params.notificationId) as unknown as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error('NOT_FOUND: Acknowledgement record not found.');
  }
  const before = serializeAcknowledgementRow(row);
  if (before.status !== 'Issued') {
    throw new Error('BAD_REQUEST: Only an active Issued acknowledgement can be reissued with Register Number.');
  }
  const stuRow = db
    .prepare('SELECT reg_no FROM students WHERE id = ? AND deleted = 0')
    .get(before.studentId) as unknown as { reg_no: string } | undefined;
  const mappedRegNo = String(stuRow?.reg_no || '').trim();
  if (!mappedRegNo) {
    throw new Error(
      'BAD_REQUEST: Student still does not have a university Register Number mapped.',
    );
  }
  const result = voidNotificationAcknowledgement({
    notificationId: params.notificationId,
    ackId: params.ackId,
    reason: cleanReason,
    reissue: true,
    actor: params.actor,
    ipAddress: params.ipAddress,
  });
  if (!result.reissued) {
    throw new Error('BAD_REQUEST: Failed to reissue acknowledgement with mapped Register Number.');
  }
  return { voided: result.voided, reissued: result.reissued };
}

export function buildNotificationDdReport(notificationId: string): NotificationDdReport {
  const notif = getExamNotificationById(notificationId);
  if (!notif) {
    throw new Error('NOT_FOUND: Exam notification not found.');
  }
  const payload = buildNotificationCandidatesPayload(notif, { skipAutoSync: true });

  const stuRows = db
    .prepare('SELECT id, reg_no, admission_no, aadhaar_last4 FROM students WHERE deleted = 0')
    .all() as unknown as Array<{
    id: string;
    reg_no: string;
    admission_no: string;
    aadhaar_last4: string;
  }>;
  const stuMeta = new Map<
    string,
    { regNo: string; admissionNo: string; aadhaarLast4: string }
  >();
  for (const s of stuRows) {
    stuMeta.set(String(s.id), {
      regNo: String(s.reg_no || '').trim(),
      admissionNo: String(s.admission_no || '').trim(),
      aadhaarLast4: String(s.aadhaar_last4 || '').trim(),
    });
  }

  const groupMap = new Map<
    string,
    {
      programme: string;
      batch: string;
      kind: 'Regular' | 'Supplementary';
      semesterLabel: string;
      candidateIds: Set<string>;
      paidIds: Set<string>;
      missingRegIds: Set<string>;
      expectedTotal: number;
      paidTotal: number;
    }
  >();

  let regularExpectedTotal = 0;
  let regularPaidTotal = 0;
  let supplementaryExpectedTotal = 0;
  let supplementaryPaidTotal = 0;
  let regularCandidateCount = 0;
  let supplementaryCandidateCount = 0;

  const missingRegNoStudents: NotificationDdReport['missingRegNoStudents'] = [];
  const combinedList = payload.combined || [];

  for (const cand of combinedList) {
    const meta = stuMeta.get(cand.studentId);
    const effectiveRegNo = (meta?.regNo || cand.regNo || '').trim();
    const isMissingRegNo = !effectiveRegNo;

    if (cand.hasRegular) {
      regularCandidateCount += 1;
      for (const rc of cand.regularComponents) {
        const expected = Number(rc.feeDue) || 0;
        const paid = Number(rc.feePaid) || 0;
        regularExpectedTotal += expected;
        regularPaidTotal += paid;

        const semLabel = `Sem ${rc.semester}`;
        const key = `${cand.course}|${cand.batch}|Regular|${semLabel}`;
        const grp = groupMap.get(key) || {
          programme: cand.course,
          batch: cand.batch,
          kind: 'Regular' as const,
          semesterLabel: semLabel,
          candidateIds: new Set<string>(),
          paidIds: new Set<string>(),
          missingRegIds: new Set<string>(),
          expectedTotal: 0,
          paidTotal: 0,
        };
        grp.candidateIds.add(cand.studentId);
        if (isComponentPaidStatus(rc.registrationStatus)) {
          grp.paidIds.add(cand.studentId);
        }
        if (isMissingRegNo) grp.missingRegIds.add(cand.studentId);
        grp.expectedTotal += expected;
        grp.paidTotal += paid;
        groupMap.set(key, grp);
      }
    }

    if (cand.hasSupplementary) {
      supplementaryCandidateCount += 1;
      for (const sc of cand.supplementaryComponents) {
        const expected = Number(sc.feeDue) || 0;
        const paid = Number(sc.feePaid) || 0;
        supplementaryExpectedTotal += expected;
        supplementaryPaidTotal += paid;

        const semLabel = `Sem ${sc.semester}`;
        const key = `${cand.course}|${cand.batch}|Supplementary|${semLabel}`;
        const grp = groupMap.get(key) || {
          programme: cand.course,
          batch: cand.batch,
          kind: 'Supplementary' as const,
          semesterLabel: semLabel,
          candidateIds: new Set<string>(),
          paidIds: new Set<string>(),
          missingRegIds: new Set<string>(),
          expectedTotal: 0,
          paidTotal: 0,
        };
        grp.candidateIds.add(cand.studentId);
        if (isComponentPaidStatus(sc.registrationStatus)) {
          grp.paidIds.add(cand.studentId);
        }
        if (isMissingRegNo) grp.missingRegIds.add(cand.studentId);
        grp.expectedTotal += expected;
        grp.paidTotal += paid;
        groupMap.set(key, grp);
      }
    }

    if (isMissingRegNo) {
      const parts: string[] = [];
      if (cand.regularComponents.length > 0) {
        parts.push(
          `Regular (${cand.regularComponents.map((r) => `Sem ${r.semester}`).join(', ')})`,
        );
      }
      if (cand.supplementaryComponents.length > 0) {
        parts.push(
          `Supplementary (${cand.supplementaryComponents.map((s) => `Sem ${s.semester}`).join(', ')})`,
        );
      }
      missingRegNoStudents.push({
        studentId: cand.studentId,
        admissionNo: meta?.admissionNo || cand.admissionNo || '',
        fullName: cand.fullName,
        fatherName: cand.fatherName,
        course: cand.course,
        batch: cand.batch,
        aadhaarMasked: meta?.aadhaarLast4 ? maskAadhaar(meta.aadhaarLast4) : '',
        kindSummary: parts.join(' + ') || 'Candidate',
        feeDue: Number(cand.feeDue.toFixed(2)),
        feePaid: Number(cand.feePaid.toFixed(2)),
        overallStatus: cand.overallStatus,
        acknowledgementNo: cand.acknowledgementNo || '',
      });
    }
  }

  const breakdownByProgrammeBatch = Array.from(groupMap.values())
    .map((g) => ({
      programme: g.programme,
      batch: g.batch,
      kind: g.kind,
      semesterLabel: g.semesterLabel,
      candidateCount: g.candidateIds.size,
      paidCount: g.paidIds.size,
      missingRegNoCount: g.missingRegIds.size,
      expectedTotal: Number(g.expectedTotal.toFixed(2)),
      paidTotal: Number(g.paidTotal.toFixed(2)),
    }))
    .sort(
      (a, b) =>
        a.programme.localeCompare(b.programme) ||
        b.batch.localeCompare(a.batch) ||
        a.kind.localeCompare(b.kind) ||
        a.semesterLabel.localeCompare(b.semesterLabel, undefined, { numeric: true }),
    );

  const paidOrAckCandidates = combinedList.filter(
    (c) => c.overallStatus === 'Paid' || c.overallStatus === 'Acknowledged',
  ).length;

  return {
    notification: {
      id: notif.id,
      title: notif.title,
      reference: notif.reference,
      sessionLabel: notif.sessionLabel,
      status: notif.status,
      examStartDate: notif.examStartDate,
    },
    summary: {
      totalCandidates: combinedList.length,
      paidOrAckCandidates,
      missingRegNoCandidates: missingRegNoStudents.length,
      regularCandidateCount,
      regularExpectedTotal: Number(regularExpectedTotal.toFixed(2)),
      regularPaidTotal: Number(regularPaidTotal.toFixed(2)),
      supplementaryCandidateCount,
      supplementaryExpectedTotal: Number(supplementaryExpectedTotal.toFixed(2)),
      supplementaryPaidTotal: Number(supplementaryPaidTotal.toFixed(2)),
      grandExpectedTotal: Number((regularExpectedTotal + supplementaryExpectedTotal).toFixed(2)),
      grandPaidTotal: Number((regularPaidTotal + supplementaryPaidTotal).toFixed(2)),
    },
    breakdownByProgrammeBatch,
    missingRegNoStudents,
  };
}

export function hideDraftOrPartialAcknowledgement(params: {
  notificationId: string;
  ackId: string;
  reason: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  hidden: ExamAcknowledgementRecord;
} {
  const cleanReason = safeTruncate(params.reason, 250);
  if (!cleanReason) {
    throw new Error(
      'BAD_REQUEST: A mandatory reason is required to delete/hide a draft or partial acknowledgement.',
    );
  }

  const row = db
    .prepare('SELECT * FROM exam_acknowledgements WHERE id = ? AND notification_id = ?')
    .get(params.ackId, params.notificationId) as unknown as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error('NOT_FOUND: Acknowledgement record not found.');
  }
  const before = serializeAcknowledgementRow(row);
  if (!before.isPartial && before.status !== 'Voided') {
    throw new Error(
      'BAD_REQUEST: Full Issued acknowledgements cannot be deleted directly. Void it first or delete the linked fee receipt.',
    );
  }
  if (before.hiddenAt) {
    throw new Error('BAD_REQUEST: This acknowledgement is already hidden.');
  }

  const nowIso = new Date().toISOString();
  runInTransaction(() => {
    db.prepare(
      `UPDATE exam_acknowledgements
       SET status = 'Voided',
           voided_by = CASE WHEN voided_by != '' THEN voided_by ELSE ? END,
           voided_at = CASE WHEN voided_at != '' THEN voided_at ELSE ? END,
           void_reason = CASE WHEN void_reason != '' THEN void_reason ELSE ? END,
           hidden_at = ?,
           hidden_by = ?,
           hide_reason = ?
       WHERE id = ?`,
    ).run(
      params.actor.username,
      nowIso,
      cleanReason,
      nowIso,
      params.actor.username,
      cleanReason,
      params.ackId,
    );

    if (before.status === 'Issued') {
      db.prepare(
        `UPDATE exam_registrations
         SET voided_at = ?,
             voided_by = ?,
             void_reason = ?,
             acknowledgement_no = '',
             verification_token = '',
             updated_at = ?
         WHERE notification_id = ? AND student_id = ?`,
      ).run(
        nowIso,
        params.actor.username,
        cleanReason,
        nowIso,
        params.notificationId,
        before.studentId,
      );
    }

    recalculateNotificationRegistrationsFromAllocations(
      params.notificationId,
      [before.studentId],
      nowIso,
    );
  });

  refreshExamFeeClassifications();

  const savedRow = db
    .prepare('SELECT * FROM exam_acknowledgements WHERE id = ?')
    .get(params.ackId) as unknown as Record<string, unknown>;
  const hidden = serializeAcknowledgementRow(savedRow);

  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: 'EXAM_ACKNOWLEDGEMENT_HIDDEN',
    target: `${params.notificationId}:${before.rollNo}`,
    details: `Marked acknowledgement ${before.acknowledgementNo} as Voided & hidden from default view`,
    before,
    after: hidden,
    reason: cleanReason,
    ipAddress: params.ipAddress ?? null,
  });
  recordNotificationPaymentDelta(params.notificationId, [before.studentId]);
  publishExamLiveEvent({
    type: 'ack_voided',
    notificationId: params.notificationId,
    studentIds: [before.studentId],
  });

  return { hidden };
}

export function updateNotificationOptionalPapers(params: {
  notificationId: string;
  optionalPapersByTarget: Record<string, string>;
  confirmOptionalPapers?: boolean;
  confirmVoidAcknowledgements?: boolean;
  reissueAfterVoid?: boolean;
  reason?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}):
  | {
      ok: true;
      notification: ExamNotificationRecord;
      voidedCount: number;
      reissuedCount: number;
    }
  | {
      ok: false;
      status: number;
      error: string;
      requiresVoidAndReissue?: boolean;
      affectedCount?: number;
      affectedStudents?: Array<{ studentId: string; rollNo: string; acknowledgementNo: string }>;
    } {
  const {
    notificationId,
    optionalPapersByTarget,
    confirmOptionalPapers = false,
    confirmVoidAcknowledgements = false,
    reissueAfterVoid = true,
    reason = '',
    actor,
    ipAddress = null,
  } = params;

  const before = getExamNotificationById(notificationId);
  if (!before) {
    return { ok: false, status: 404, error: 'Exam notification not found.' };
  }

  const sanitized = sanitizeOptionalPapersMap(optionalPapersByTarget);
  const catalog = getAllPaperCatalog();
  const catCheck = validateOptionalPapersAgainstCatalog(sanitized, catalog);
  if (!catCheck.ok) {
    return { ok: false, status: 400, error: catCheck.error };
  }

  if (before.status === 'open' || confirmOptionalPapers) {
    const missing = findMissingNotificationOptionalTargets(
      before.semestersByProgramme,
      sanitized,
      catalog,
    );
    if (missing.length > 0) {
      return {
        ok: false,
        status: 400,
        error: `Set required optional paper(s) for ${missing
          .map((m) => `${m.programmeLabel} Sem ${m.semester}`)
          .join(', ')} before confirming.`,
      };
    }
  }

  const allKeys = new Set([
    ...Object.keys(before.optionalPapersByTarget || {}),
    ...Object.keys(sanitized),
  ]);
  const changedTargets: Array<{ progKey: NotificationProgrammeKey; semester: number }> = [];
  for (const k of allKeys) {
    const prevVal = (before.optionalPapersByTarget?.[k] || '').toUpperCase();
    const nextVal = (sanitized[k] || '').toUpperCase();
    if (prevVal !== nextVal) {
      const m = /^(LLB|BALLB|BBALLB):(\d{1,2})$/.exec(k);
      if (m) {
        changedTargets.push({
          progKey: m[1] as NotificationProgrammeKey,
          semester: Number(m[2]),
        });
      }
    }
  }

  const affectedAcks = findActiveAcknowledgementsAffectedByOptionalChange(
    notificationId,
    changedTargets,
  );
  const cleanReason = safeTruncate(reason, 250);
  if (affectedAcks.length > 0 && (!confirmVoidAcknowledgements || !cleanReason)) {
    return {
      ok: false,
      status: 409,
      requiresVoidAndReissue: true,
      affectedCount: affectedAcks.length,
      affectedStudents: affectedAcks.map((a) => ({
        studentId: a.studentId,
        rollNo: a.rollNo,
        acknowledgementNo: a.acknowledgementNo,
      })),
      error: `${affectedAcks.length} issued acknowledgement(s) are affected by changing optional paper(s). Confirm Void & Reissue with a mandatory reason.`,
    };
  }

  const nowIso = new Date().toISOString();
  db.prepare(
    'UPDATE exam_notifications SET optional_papers_by_target_json = ?, updated_at = ? WHERE id = ?',
  ).run(JSON.stringify(sanitized), nowIso, notificationId);

  const updated = getExamNotificationById(notificationId)!;
  syncStudentOptionalChoicesFromNotificationAndResults(updated, actor.username);

  let voidedCount = 0;
  let reissuedCount = 0;
  for (const ack of affectedAcks) {
    const res = voidNotificationAcknowledgement({
      notificationId,
      ackId: ack.id,
      reason: cleanReason || 'Optional paper updated for session',
      reissue: reissueAfterVoid,
      actor,
      ipAddress,
    });
    voidedCount++;
    if (res.reissued) reissuedCount++;
  }

  if (affectedAcks.length === 0) {
    syncRegistrationsAndMatchPayments(notificationId, actor.username, { pruneOutOfWindow: true });
  }

  writeAuditLog({
    actorId: actor.id,
    actorUsername: actor.username,
    actorRole: actor.role,
    action:
      voidedCount > 0 ? 'EXAM_OPTIONAL_PAPER_CHANGED_REISSUED' : 'EXAM_OPTIONAL_PAPER_UPDATED',
    target: notificationId,
    details: `Updated optional papers for "${updated.title}" (voided ${voidedCount}, reissued ${reissuedCount})`,
    before: before.optionalPapersByTarget,
    after: updated.optionalPapersByTarget,
    reason: cleanReason || undefined,
    ipAddress,
  });

  return { ok: true, notification: updated, voidedCount, reissuedCount };
}

export function buildStudentEligibilityForApi(params: {
  rollNo: string;
  notificationId?: string;
}): EligibilityApiResponse | null {
  const cleanRoll = cleanRollMatch(params.rollNo);
  if (!cleanRoll) return null;

  const trimmedRoll = String(params.rollNo || '').trim();
  let stuRow = db
    .prepare(
      `SELECT id, reg_no, data_json
       FROM students
       WHERE deleted = 0 AND (id = ? OR reg_no = ?)
       LIMIT 1`,
    )
    .get(trimmedRoll, trimmedRoll) as unknown as
    | { id: string; reg_no: string; data_json: string }
    | undefined;
  if (!stuRow) {
    stuRow = db
      .prepare(
        `SELECT id, reg_no, data_json
         FROM students
         WHERE deleted = 0
           AND (UPPER(REPLACE(COALESCE(reg_no, ''), ' ', '')) = ?
             OR UPPER(REPLACE(id, ' ', '')) = ?)
         LIMIT 1`,
      )
      .get(cleanRoll, cleanRoll) as unknown as
      | { id: string; reg_no: string; data_json: string }
      | undefined;
  }
  const student: StudentRecord | null = stuRow
    ? (JSON.parse(stuRow.data_json) as StudentRecord)
    : null;
  if (!student) return null;

  let notif: ExamNotificationRecord | null = null;
  if (params.notificationId) {
    notif = getExamNotificationById(params.notificationId);
  } else {
    const allNotifs = getAllExamNotifications('active');
    notif = allNotifs.find((n) => n.status === 'open') || allNotifs[0] || null;
  }

  const studentDto: EligibilityApiResponse['student'] = {
    id: student.id,
    regNo: student.regNo,
    fullName: student.fullName,
    fatherName: student.fatherName,
    course: student.course,
    batch: student.batch,
    status: student.status,
  };

  if (!notif) {
    return {
      ok: true,
      rollNo: student.regNo,
      student: studentDto,
      notification: null,
      regular: { eligible: false, semesters: [], expectedFee: 0, paidFee: 0, balance: 0 },
      supplementary: { eligible: false, semesters: [], expectedFee: 0, paidFee: 0, balance: 0 },
      combined: {
        expectedFee: 0,
        paidFee: 0,
        balance: 0,
        overallStatus: 'Not Paid',
        pendingBadge: null,
      },
      warnings: ['No active exam notification found.'],
    };
  }

  const notifDto: NonNullable<EligibilityApiResponse['notification']> = {
    id: notif.id,
    reference: notif.reference,
    title: notif.title,
    sessionLabel: notif.sessionLabel,
    applyFrom: notif.applyFrom || '',
    status: notif.status,
    lastDateNoFine: notif.lastDateNoFine,
    lastDateWithFine: notif.lastDateWithFine,
    examStartDate: notif.examStartDate,
  };

  // Never auto-sync or alter closed/draft notifications on eligibility read; read allocated payments only
  if (notif.status === 'open') {
    const hasRegs = db
      .prepare('SELECT 1 FROM exam_registrations WHERE notification_id = ? LIMIT 1')
      .get(notif.id);
    if (hasRegs) {
      const touched = matchFeesFastIntoExistingRegistrations({
        notification: notif,
        studentIds: [student.id],
        actorUsername: 'eligibility-api',
      });
      if (touched.length > 0) {
        refreshExamFeeClassifications(touched);
        recordNotificationPaymentDelta(notif.id, [student.id]);
      }
    } else {
      syncRegistrationsAndMatchPayments(notif.id, 'eligibility-api');
    }
  }
  const combined = buildCombinedCandidatesForStudentIds(notif, [student.id]).find(
    (c) => c.studentId === student!.id,
  );

  if (!combined) {
    return {
      ok: true,
      rollNo: student.regNo,
      student: studentDto,
      notification: notifDto,
      regular: { eligible: false, semesters: [], expectedFee: 0, paidFee: 0, balance: 0 },
      supplementary: { eligible: false, semesters: [], expectedFee: 0, paidFee: 0, balance: 0 },
      combined: {
        expectedFee: 0,
        paidFee: 0,
        balance: 0,
        overallStatus: 'Not Paid',
        pendingBadge: null,
      },
      warnings: ['Student has no Regular or Supplementary papers due in this notification.'],
    };
  }

  const warnings: string[] = [];
  if (!String(notif.applyFrom || '').trim() || !computeNotificationPaymentWindow(notif).isConfigured) {
    warnings.push('Set Apply From to enable payment matching — receipts are not auto-matched yet.');
  }
  const activeSupp = combined.supplementaryComponents.filter(
    (sc) => sc.selectedPaperCodes.length > 0,
  );
  if (combined.regularComponents.length > 0 && activeSupp.length > 0) {
    warnings.push(
      `Student has BOTH Regular (${combined.regularComponents
        .map((rc) => `Sem ${rc.semester}`)
        .join(', ')}) and Supplementary (${activeSupp
        .map((s) => `Sem ${s.semester}`)
        .join(', ')}) fees. Collect under separate fee heads (Exam Fee/UG Exam Fee vs UG Supply Fee).`,
    );
  }
  if (combined.pendingBadge === 'Supplementary pending') {
    warnings.push(
      `Regular fee is Paid, but Supplementary fee (₹${Math.max(
        0,
        activeSupp.reduce((s, sc) => s + sc.feeDue - sc.feePaid, 0),
      )}) is still pending.`,
    );
  } else if (combined.pendingBadge === 'Regular pending' && combined.regularComponent) {
    warnings.push(
      `Supplementary fee is Paid, but Regular Sem ${combined.regularComponent.semester} fee (₹${Math.max(
        0,
        combined.regularComponent.feeDue - combined.regularComponent.feePaid,
      )}) is still pending.`,
    );
  }
  if (combined.needsVerification) {
    warnings.push(
      'One or more Supplementary optional papers used session fallback — Please verify student’s originally chosen paper.',
    );
  }
  if (combined.regularComponents.some((rc) => rc.missingOptionalGroups.length > 0)) {
    warnings.push('Regular optional paper selection is still missing for this semester.');
  }
  if (combined.hasOverpaymentWarning && (combined.unallocatedSurplusAmount || 0) > 0) {
    warnings.push(
      `Student has unallocated / overpaid exam fee balance of ₹${combined.unallocatedSurplusAmount}.`,
    );
  }

  const regExpected = combined.regularComponents.reduce((s, c) => s + c.feeDue, 0);
  const regPaid = combined.regularComponents.reduce((s, c) => s + c.feePaid, 0);
  const suppExpected = combined.supplementaryComponents.reduce((s, c) => s + c.feeDue, 0);
  const suppPaid = combined.supplementaryComponents.reduce((s, c) => s + c.feePaid, 0);

  return {
    ok: true,
    rollNo: combined.regNo,
    student: studentDto,
    notification: notifDto,
    regular: {
      eligible: combined.regularComponents.length > 0,
      semesters: combined.regularComponents.map((rc) => ({
        semester: rc.semester,
        feeDue: rc.feeDue,
        feePaid: rc.feePaid,
        balance: rc.balance,
        status: rc.registrationStatus,
        papers: rc.papers.map((p) => ({
          paperCode: p.paperCode,
          paperName: p.paperName,
          paperType: p.paperType,
          optionalGroup: p.optionalGroup,
        })),
      })),
      expectedFee: regExpected,
      paidFee: regPaid,
      balance: Math.max(0, Number((regExpected - regPaid).toFixed(2))),
    },
    supplementary: {
      eligible: combined.supplementaryComponents.length > 0,
      semesters: combined.supplementaryComponents.map((sc) => ({
        semester: sc.semester,
        paperCount: sc.selectedPaperCodes.length,
        appliedRule: sc.breakdown?.appliedRule || '',
        feeDue: sc.feeDue,
        feePaid: sc.feePaid,
        balance: sc.balance,
        status: sc.registrationStatus,
        papers: sc.papers.map((p) => ({
          paperCode: p.paperCode,
          paperName: p.paperName,
          paperType: p.paperType,
          selected: p.selected !== false,
          needsVerification: Boolean(p.needsVerification),
        })),
      })),
      expectedFee: suppExpected,
      paidFee: suppPaid,
      balance: Math.max(0, Number((suppExpected - suppPaid).toFixed(2))),
    },
    combined: {
      expectedFee: combined.feeDue,
      paidFee: combined.feePaid,
      balance: combined.balance,
      overallStatus: combined.overallStatus,
      pendingBadge: combined.pendingBadge,
    },
    warnings,
  };
}

function serializeCleanupReportRow(row: Record<string, unknown>): PaymentCleanupReport {
  const affectedStudents = safeJsonParse<PaymentCleanupAffectedStudent[]>(
    row.affected_students_json,
    [],
  );
  const issuedAckConflicts = safeJsonParse<PaymentCleanupAckConflict[]>(
    row.issued_ack_conflicts_json,
    [],
  );
  const receiptsHistoricalCount = Number(row.receipts_historical_count) || 0;
  const studentsChangedCount = Number(row.students_changed_count) || 0;
  return {
    id: String(row.id),
    runId: String(row.run_id || ''),
    ranAt: String(row.ran_at || ''),
    receiptsHistoricalCount,
    studentsChangedCount,
    affectedStudents,
    issuedAckConflicts,
    bannerDismissedAt: String(row.banner_dismissed_at || ''),
    bannerDismissedBy: String(row.banner_dismissed_by || ''),
    hasImpact:
      receiptsHistoricalCount > 0 ||
      studentsChangedCount > 0 ||
      affectedStudents.length > 0 ||
      issuedAckConflicts.length > 0,
  };
}

export function getLatestPaymentCleanupReport(): PaymentCleanupReport | null {
  try {
    const row = db
      .prepare('SELECT * FROM payment_cleanup_reports ORDER BY created_at DESC LIMIT 1')
      .get() as unknown as Record<string, unknown> | undefined;
    return row ? serializeCleanupReportRow(row) : null;
  } catch {
    return null;
  }
}

export function dismissPaymentCleanupBanner(params: {
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): PaymentCleanupReport | null {
  const existing = getLatestPaymentCleanupReport();
  if (!existing) return null;
  if (!existing.bannerDismissedAt) {
    const nowIso = new Date().toISOString();
    db.prepare(
      'UPDATE payment_cleanup_reports SET banner_dismissed_at = ?, banner_dismissed_by = ? WHERE id = ?',
    ).run(nowIso, params.actor.username, existing.id);
    writeAuditLog({
      actorId: params.actor.id,
      actorUsername: params.actor.username,
      actorRole: params.actor.role,
      action: 'PAYMENT_CLEANUP_BANNER_DISMISSED',
      target: existing.runId,
      details: `Dismissed payment cleanup banner for run ${existing.runId}`,
      ipAddress: params.ipAddress ?? null,
    });
  }
  return getLatestPaymentCleanupReport();
}

export function buildCleanupReportCsv(report: PaymentCleanupReport): string {
  const esc = (v: unknown) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = [
    'Roll No',
    'Full Name',
    'Notification',
    'Before Status',
    'After Status',
    'Before Fee Paid',
    'After Fee Paid',
    'Unlinked Receipts',
    'Reason',
  ].join(',');
  const lines = report.affectedStudents.map((s) =>
    [
      s.rollNo,
      s.fullName,
      s.notificationTitle,
      s.beforeStatus,
      s.afterStatus,
      s.beforeFeePaid,
      s.afterFeePaid,
      s.unlinkedReceipts.join('; '),
      s.reason,
    ]
      .map(esc)
      .join(','),
  );
  return [header, ...lines].join('\r\n');
}

export function runOneTimePaymentCleanupMigration(): PaymentCleanupReport | null {
  const existing = getLatestPaymentCleanupReport();
  if (existing) {
    return existing;
  }

  const notifications = getAllExamNotifications('active').filter(
    (n) => n.status === 'open' || n.status === 'draft',
  );
  const activeAllocCountRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE status = 'active'")
    .get() as unknown as { cnt: number };

  if (
    DB_PATH_RESOLVED &&
    DB_PATH_RESOLVED !== ':memory:' &&
    fs.existsSync(DB_PATH_RESOLVED) &&
    (notifications.length > 0 || Number(activeAllocCountRow?.cnt || 0) > 0)
  ) {
    try {
      const backupDir = path.join(path.dirname(DB_PATH_RESOLVED), 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const recentCleanupBackup = fs
        .readdirSync(backupDir)
        .some((f) => f.startsWith('rgil-pre-payment-cleanup-') && f.endsWith('.sqlite'));
      if (!recentCleanupBackup) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupPath = path
          .join(backupDir, `rgil-pre-payment-cleanup-${stamp}.sqlite`)
          .replace(/'/g, "''");
        db.exec(`VACUUM INTO '${backupPath}'`);
      }
    } catch (err) {
      console.warn(
        '[PaymentCleanup] Pre-cleanup DB backup warning:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  const runId = `cleanup_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();
  const unlinkedFeeIds = new Set<string>();
  const affectedStudents: PaymentCleanupAffectedStudent[] = [];
  const issuedAckConflicts: PaymentCleanupAckConflict[] = [];
  const changedStudentIds = new Set<string>();

  for (const notif of notifications) {
    const plan = computeNotificationReconcilePlan(notif.id);
    if (!plan) continue;

    for (const conflict of plan.preview.issuedAckConflicts) {
      issuedAckConflicts.push({
        notificationId: notif.id,
        notificationTitle: notif.title,
        ...conflict,
      });
    }

    const beforeRegSnapshot = db
      .prepare(
        `SELECT er.id, er.student_id, er.roll_no, er.fee_due, er.fee_paid AS stored_fee_paid,
                er.status AS stored_status,
                COALESCE((
                  SELECT SUM(efa.allocated_amount)
                  FROM exam_fee_allocations efa
                  INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
                  WHERE efa.registration_id = er.id
                    AND efa.status = 'active'
                    AND ef.deleted_at IS NULL
                    AND COALESCE(ef.classification, '') != 'Ignored'
                ), 0) AS active_paid
         FROM exam_registrations er
         WHERE er.notification_id = ?`,
      )
      .all(notif.id) as unknown as Array<{
        id: string;
        student_id: string;
        roll_no: string;
        fee_due: number;
        stored_fee_paid: number;
        stored_status: string;
        active_paid: number;
      }>;

    const regMismatch = beforeRegSnapshot.some((r) => {
      if (plan.protectedStudentIds.has(String(r.student_id))) return false;
      const storedPaid = Number(r.stored_fee_paid) || 0;
      const activePaid = Number(r.active_paid) || 0;
      return Math.abs(storedPaid - activePaid) > 0.009;
    });

    if (
      plan.unlinks.length > 0 ||
      plan.trims.length > 0 ||
      plan.staleZeroDeleteIds.length > 0 ||
      regMismatch
    ) {
      const undoPayload = applyPlanOperationsToDb({
        plan,
        actorUsername: 'system-cleanup',
        pruneOutOfWindow: true,
        cleanupBatchId: runId,
      });
      for (const u of undoPayload.unlinkedAllocations) {
        unlinkedFeeIds.add(u.examFeeId);
      }

      for (const st of plan.preview.affectedStudents) {
        const unlinkedList = st.unlinkedReceipts;
        const reasonParts: string[] = [];
        if (unlinkedList.length > 0) {
          reasonParts.push(
            `Unlinked out-of-window / excess receipt(s): ${unlinkedList.join(', ')}`,
          );
        }
        if (st.addedReceipts.length > 0) {
          reasonParts.push(`Reallocated in-window receipt(s): ${st.addedReceipts.join(', ')}`);
        }
        if (st.previousStatus !== st.nextStatus) {
          changedStudentIds.add(st.studentId);
        }
        affectedStudents.push({
          studentId: st.studentId,
          rollNo: st.rollNo,
          fullName: st.fullName,
          notificationId: notif.id,
          notificationTitle: notif.title,
          beforeStatus: st.previousStatus,
          afterStatus: st.nextStatus,
          beforeFeePaid: st.previousFeePaid,
          afterFeePaid: st.nextFeePaid,
          unlinkedReceipts: unlinkedList,
          reason:
            reasonParts.join('; ') || 'Synchronized registration from active fee allocations',
        });
      }
    }
  }

  refreshExamFeeClassifications();

  let receiptsHistoricalCount = 0;
  if (unlinkedFeeIds.size > 0) {
    const placeholders = Array.from(unlinkedFeeIds).map(() => '?').join(', ');
    const histRows = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM exam_fees WHERE id IN (${placeholders}) AND classification = 'Historical'`,
      )
      .get(...Array.from(unlinkedFeeIds)) as unknown as { cnt: number };
    receiptsHistoricalCount = Number(histRows?.cnt || 0);
  }

  const studentsChangedCount = changedStudentIds.size;
  const reportId = 'cleanup_v1';

  runInTransaction(() => {
    db.prepare(
      `INSERT OR IGNORE INTO payment_cleanup_reports (
        id, run_id, ran_at, receipts_historical_count, students_changed_count,
        affected_students_json, issued_ack_conflicts_json,
        banner_dismissed_at, banner_dismissed_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', '', ?)`,
    ).run(
      reportId,
      runId,
      nowIso,
      receiptsHistoricalCount,
      studentsChangedCount,
      JSON.stringify(affectedStudents),
      JSON.stringify(issuedAckConflicts),
      nowIso,
    );

    writeAuditLog({
      actorId: null,
      actorUsername: 'system-cleanup',
      actorRole: 'system',
      action: 'PAYMENT_CLEANUP_MIGRATION_COMPLETED',
      target: runId,
      details: `Startup payment cleanup completed: ${receiptsHistoricalCount} receipt(s) became Historical, ${studentsChangedCount} student(s) changed status, ${affectedStudents.length} affected student row(s), ${issuedAckConflicts.length} protected Issued Ack conflict(s).`,
      after: {
        runId,
        receiptsHistoricalCount,
        studentsChangedCount,
        affectedStudentsCount: affectedStudents.length,
        issuedAckConflictsCount: issuedAckConflicts.length,
      },
      ipAddress: null,
    });
  });

  return getLatestPaymentCleanupReport();
}

export function buildCandidatePaymentExplanation(
  notificationId: string,
  studentId: string,
): CandidatePaymentExplanationPayload | null {
  const notif = getExamNotificationById(notificationId);
  if (!notif) return null;

  const payload = buildNotificationCandidatesPayload(notif, { skipAutoSync: true });
  const comb = (payload.combined || []).find((c) => c.studentId === studentId);

  const studentRow = db
    .prepare('SELECT id, reg_no, data_json FROM students WHERE id = ? AND deleted = 0')
    .get(studentId) as unknown as { id: string; reg_no: string; data_json: string } | undefined;
  const studentObj = studentRow ? (JSON.parse(studentRow.data_json) as StudentRecord) : null;
  const regNo = comb?.regNo || studentObj?.regNo || '';
  const fullName = comb?.fullName || studentObj?.fullName || '';
  if (!comb && !studentObj) return null;

  const paymentWindow = computeNotificationPaymentWindow(notif);
  const cleanRoll = cleanRollMatch(regNo);

  const feeRows = db
    .prepare(
      `SELECT id, receipt_id, receipt_no, receipt_date, fee_head, fee_type, amount,
              payment_mode, payment_ref, matched_student_id, roll_no, classification,
              deleted_at, delete_reason, created_at
       FROM exam_fees
       WHERE fee_type != 'Revaluation'
       ORDER BY receipt_date ASC, created_at ASC, id ASC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  const studentFees = feeRows.filter(
    (f) =>
      String(f.matched_student_id || '') === studentId ||
      (cleanRoll && cleanRollMatch(f.roll_no) === cleanRoll),
  );

  const activeAllocs = db
    .prepare(
      `SELECT efa.exam_fee_id, efa.notification_id, efa.registration_id, efa.kind, efa.semester,
              efa.allocated_amount, efa.match_mode, en.title AS notification_title
       FROM exam_fee_allocations efa
       INNER JOIN exam_notifications en ON en.id = efa.notification_id
       INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
       WHERE efa.student_id = ? AND efa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL`,
    )
    .all(studentId) as unknown as Array<Record<string, unknown>>;

  const allocsHereByFee = new Map<
    string,
    Array<{ kind: string; semester: number; amount: number; matchMode: string }>
  >();
  const allocsOtherByFee = new Map<
    string,
    Array<{ notificationId: string; title: string; amount: number }>
  >();
  for (const a of activeAllocs) {
    const fId = String(a.exam_fee_id);
    const nId = String(a.notification_id);
    const amt = Number(a.allocated_amount) || 0;
    if (nId === notificationId) {
      const list = allocsHereByFee.get(fId) || [];
      list.push({
        kind: String(a.kind || 'Regular'),
        semester: Number(a.semester) || 0,
        amount: amt,
        matchMode: String(a.match_mode || 'auto'),
      });
      allocsHereByFee.set(fId, list);
    } else {
      const list = allocsOtherByFee.get(fId) || [];
      list.push({
        notificationId: nId,
        title: String(a.notification_title || nId),
        amount: amt,
      });
      allocsOtherByFee.set(fId, list);
    }
  }

  const manualUnlinks = db
    .prepare(
      `SELECT exam_fee_id, unlink_reason
       FROM exam_fee_allocations
       WHERE notification_id = ? AND student_id = ? AND status = 'unlinked' AND COALESCE(cleanup_batch_id, '') = ''`,
    )
    .all(notificationId, studentId) as unknown as Array<{ exam_fee_id: string; unlink_reason: string }>;
  const manualUnlinkReasonByFee = new Map<string, string>();
  for (const u of manualUnlinks) {
    manualUnlinkReasonByFee.set(String(u.exam_fee_id), String(u.unlink_reason || ''));
  }

  const activeRegComps = (comb?.regularComponents || []).filter(
    (c) => c.registrationStatus !== 'Withdrawn',
  );
  const activeSuppComps = (comb?.supplementaryComponents || []).filter(
    (c) =>
      c.registrationStatus !== 'Withdrawn' &&
      (c.selectedPaperCodes.length > 0 || c.feeDue > 0 || c.feePaid > 0),
  );
  const regDueTotal = activeRegComps.reduce((s, c) => s + c.feeDue, 0);
  const regPaidTotal = activeRegComps.reduce((s, c) => s + c.feePaid, 0);
  const suppDueTotal = activeSuppComps.reduce((s, c) => s + c.feeDue, 0);
  const suppPaidTotal = activeSuppComps.reduce((s, c) => s + c.feePaid, 0);

  const receipts: CandidateReceiptExplanationItem[] = studentFees.map((f) => {
    const fId = String(f.id);
    const feeHead = String(f.fee_head || 'Exam Fee') as ExamFeeHead;
    const feeType = String(f.fee_type || 'Regular') as ExamFeeType;
    const receiptDate = String(f.receipt_date || '');
    const amount = Number(f.amount) || 0;
    const classification = String(f.classification || '');
    const isSuppReceipt =
      feeType.toLowerCase() === 'supplementary' ||
      feeHead.toLowerCase() === 'ug supply fee';

    const hereList = allocsHereByFee.get(fId) || [];
    const otherList = allocsOtherByFee.get(fId) || [];
    const allocatedHere = Number(
      hereList.reduce((s, a) => s + a.amount, 0).toFixed(2),
    );
    const allocatedOther = Number(
      otherList.reduce((s, a) => s + a.amount, 0).toFixed(2),
    );

    if (allocatedHere > 0) {
      const targetDesc = hereList
        .map((a) => `${a.kind} Sem ${a.semester} (₹${a.amount}, ${a.matchMode === 'manual' ? 'manual' : 'auto'})`)
        .join('; ');
      return {
        examFeeId: fId,
        receiptId: String(f.receipt_id || ''),
        receiptNo: String(f.receipt_no || ''),
        receiptDate,
        feeHead,
        feeType,
        amount,
        paymentMode: String(f.payment_mode || ''),
        paymentRef: String(f.payment_ref || ''),
        decision: 'counted',
        allocatedAmount: allocatedHere,
        allocations: hereList.map((a) => ({
          kind: a.kind,
          semester: a.semester,
          allocatedAmount: a.amount,
          matchMode: a.matchMode === 'manual' ? 'manual' : 'auto',
        })),
        reason: `Counted (allocated to this notification: ${targetDesc})`,
        allocatedNotificationId: notificationId,
        allocatedNotificationTitle: notif.title,
        classification,
      };
    }

    if (f.deleted_at) {
      const delRsn = String(f.delete_reason || '').trim();
      return {
        examFeeId: fId,
        receiptId: String(f.receipt_id || ''),
        receiptNo: String(f.receipt_no || ''),
        receiptDate,
        feeHead,
        feeType,
        amount,
        paymentMode: String(f.payment_mode || ''),
        paymentRef: String(f.payment_ref || ''),
        decision: 'not_counted',
        allocatedAmount: 0,
        reason: delRsn
          ? `Not counted: receipt deleted (${delRsn})`
          : 'Not counted: receipt deleted',
        classification: 'Deleted',
      };
    }

    let reason = '';
    const otherTitles = Array.from(new Set(otherList.map((o) => o.title)));
    if (classification === 'Ignored') {
      reason = 'Not counted: receipt is marked Ignored in ledger';
    } else if (otherList.length > 0 && allocatedOther >= amount - 0.01) {
      reason = `Not counted: already allocated to another notification (${otherTitles.join(', ')})`;
    } else if (!paymentWindow.isConfigured) {
      reason = 'Not counted: Apply From is not set on this notification';
    } else if (!receiptDate) {
      reason = 'Not counted: receipt date is missing';
    } else if (receiptDate < paymentWindow.applyFrom) {
      reason = `Not counted: before Apply From (${receiptDate} < ${paymentWindow.applyFrom})`;
    } else if (receiptDate > paymentWindow.endDate) {
      reason = `Not counted: after the last allowed date (${receiptDate} > ${paymentWindow.endDate})`;
    } else if (manualUnlinkReasonByFee.has(fId)) {
      const rsn = manualUnlinkReasonByFee.get(fId);
      reason = rsn
        ? `Not counted: manually unlinked by staff (${rsn})`
        : 'Not counted: manually unlinked by staff';
    } else if (isSuppReceipt && activeSuppComps.length === 0) {
      reason = `Not counted: receipt is ${feeHead} (Supplementary), but student has no active Supplementary fee due in this notification`;
    } else if (!isSuppReceipt && activeRegComps.length === 0) {
      reason = `Not counted: receipt is ${feeHead} (Regular), but student has no active Regular fee due in this notification`;
    } else if (otherList.length > 0) {
      reason = `Not counted: partially allocated to another notification (${otherTitles.join(', ')})`;
    } else if (
      (isSuppReceipt && suppDueTotal <= suppPaidTotal + 0.009) ||
      (!isSuppReceipt && regDueTotal <= regPaidTotal + 0.009)
    ) {
      const compLabel = isSuppReceipt ? 'Supplementary' : 'Regular';
      const compDue = isSuppReceipt ? suppDueTotal : regDueTotal;
      reason = `Not counted: ${compLabel} fee due (₹${compDue}) is already covered by earlier receipt(s)`;
    } else {
      reason = `Not counted: unallocated receipt (${classification || 'Unallocated'})`;
    }

    return {
      examFeeId: fId,
      receiptId: String(f.receipt_id || ''),
      receiptNo: String(f.receipt_no || ''),
      receiptDate,
      feeHead,
      feeType,
      amount,
      paymentMode: String(f.payment_mode || ''),
      paymentRef: String(f.payment_ref || ''),
      decision: 'not_counted',
      allocatedAmount: 0,
      reason,
      allocatedNotificationId: otherList[0]?.notificationId,
      allocatedNotificationTitle: otherTitles[0],
      classification,
    };
  });

  return {
    notificationId: notif.id,
    notificationTitle: notif.title,
    studentId,
    regNo,
    fullName,
    applyFrom: paymentWindow.applyFrom || '',
    windowEndDate: paymentWindow.endDate || '',
    isWindowConfigured: paymentWindow.isConfigured,
    totalDue: comb?.feeDue ?? 0,
    totalAllocated: comb?.feePaid ?? 0,
    totalSurplus: comb?.unallocatedSurplusAmount ?? 0,
    receipts,
  };
}

function escapeHtml(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderPublicVerifyHtml(codeInput: string): { statusCode: number; html: string } {
  const queryCode = safeTruncate(codeInput, 120).trim();
  const baseCss = `
    body{margin:0;background:#f4f5f7;color:#111827;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}
    .bar{background:#002147;color:#fff;border-bottom:3px solid #c9a227;padding:14px 20px;}
    .bar h1{margin:0;font-size:17px;letter-spacing:0.2px;}
    .bar p{margin:3px 0 0;font-size:12px;color:#e5e7eb;}
    .wrap{max-width:740px;margin:24px auto;padding:0 16px;}
    .card{background:#fff;border:1px solid #d1d5db;border-radius:4px;overflow:hidden;}
    .banner-valid{background:#ecfdf5;border-bottom:1px solid #a7f3d0;color:#065f46;padding:14px 18px;font-weight:700;font-size:15px;}
    .banner-void{background:#fef2f2;border-bottom:2px solid #dc2626;color:#991b1b;padding:16px 18px;font-weight:800;font-size:16px;letter-spacing:0.3px;}
    .banner-missing{background:#fffbeb;border-bottom:1px solid #fcd34d;color:#92400e;padding:14px 18px;font-weight:700;font-size:15px;}
    .sec{padding:16px 18px;border-bottom:1px solid #e5e7eb;}
    .sec:last-child{border-bottom:none;}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;}
    .lbl{font-size:11px;text-transform:uppercase;color:#6b7280;font-weight:600;margin-bottom:2px;}
    .val{font-size:14px;color:#111827;font-weight:600;word-break:break-word;}
    .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;}
    table{width:100%;border-collapse:collapse;font-size:13px;margin-top:8px;}
    th,td{border:1px solid #e5e7eb;padding:7px 9px;text-align:left;}
    th{background:#f9fafb;color:#374151;font-size:11px;text-transform:uppercase;}
    form{display:flex;gap:8px;flex-wrap:wrap;}
    input[type=text]{flex:1;min-width:220px;padding:8px 10px;border:1px solid #cbd5e1;border-radius:3px;font-size:13px;}
    button{background:#002147;color:#fff;border:1px solid #002147;padding:8px 14px;border-radius:3px;font-weight:600;cursor:pointer;font-size:13px;}
  `;

  if (!queryCode) {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Acknowledgement Verification — RGIL Academic Records</title><style>${baseCss}</style></head><body>
      <header class="bar"><h1>RGIL Academic Records</h1><p>Examination Fee Acknowledgement Verification</p></header>
      <main class="wrap"><div class="card"><div class="sec">
        <div class="lbl">Verify Acknowledgement</div>
        <p style="margin:4px 0 12px;font-size:13px;color:#374151;">Enter the Acknowledgement Number (e.g. RGIL/ACK/2026/0001-XXXX) or Verification Token printed on the slip.</p>
        <form method="get" action="/verify">
          <input type="text" name="ack" placeholder="Acknowledgement No or Token" required />
          <button type="submit">Verify</button>
        </form>
      </div></div></main></body></html>`;
    return { statusCode: 200, html };
  }

  const row = db
    .prepare(
      `SELECT ack.*, en.title AS notification_title, en.session_label AS session_label,
              en.exam_session AS exam_session, en.exam_start_date AS exam_start_date,
              st.reg_no AS student_reg_no, st.course AS student_course, st.batch AS student_batch,
              st.data_json AS student_data_json
       FROM exam_acknowledgements ack
       LEFT JOIN exam_notifications en ON en.id = ack.notification_id
       LEFT JOIN students st ON st.id = ack.student_id
       WHERE UPPER(TRIM(ack.acknowledgement_no)) = UPPER(?)
          OR UPPER(TRIM(ack.verification_token)) = UPPER(?)
       ORDER BY ack.issued_at DESC
       LIMIT 1`,
    )
    .get(queryCode, queryCode) as unknown as Record<string, unknown> | undefined;

  if (!row) {
    // Also check Revaluation Acknowledgements
    const rvRow = db
      .prepare(
        `SELECT ack.*, en.title AS notification_title, en.session_label AS session_label,
                en.exam_session AS exam_session, en.exam_start_date AS exam_start_date,
                st.reg_no AS student_reg_no, st.course AS student_course, st.batch AS student_batch,
                st.data_json AS student_data_json
         FROM revaluation_acknowledgements ack
         LEFT JOIN exam_notifications en ON en.id = ack.notification_id
         LEFT JOIN students st ON st.id = ack.student_id
         WHERE UPPER(TRIM(ack.acknowledgement_no)) = UPPER(?)
            OR UPPER(TRIM(ack.verification_token)) = UPPER(?)
         ORDER BY ack.issued_at DESC
         LIMIT 1`,
      )
      .get(queryCode, queryCode) as unknown as Record<string, unknown> | undefined;

    if (rvRow) {
      const rvAck = serializeRevaluationAckRow(rvRow);
      let rvStuName = '';
      try {
        const parsed = JSON.parse(String(rvRow.student_data_json || '{}')) as { fullName?: string };
        rvStuName = String(parsed.fullName || '');
      } catch {
        rvStuName = '';
      }
      const course = String(rvRow.student_course || '');
      const batch = String(rvRow.student_batch || '');
      const rollNo = redactAadhaarInString(String(rvRow.student_reg_no || rvAck.rollNo || ''));
      const rollDisplay = rollNo || 'Register No: pending';
      const isVoided = rvAck.status === 'Voided';

      const rvReplacement = isVoided
        ? (db
            .prepare(
              `SELECT acknowledgement_no FROM revaluation_acknowledgements
               WHERE replaces_ack_id = ? AND status = 'Issued'
               ORDER BY issued_at DESC LIMIT 1`,
            )
            .get(rvAck.id) as unknown as { acknowledgement_no?: string } | undefined)
        : undefined;

      const rvHeading = buildRevaluationAcknowledgementHeading({
        course,
        rollNo,
        semesters: rvAck.semesters,
        notification: {
          sessionLabel: String(rvRow.session_label || ''),
          examSession: String(rvRow.exam_session || ''),
          title: String(rvRow.notification_title || ''),
          examStartDate: String(rvRow.exam_start_date || ''),
        },
        issuedAt: rvAck.issuedAt,
      });

      const rvBanner = isVoided
        ? `<div class="banner-void">VOIDED — NOT VALID</div>`
        : `<div class="banner-valid">VALID REVALUATION ACKNOWLEDGEMENT</div>`;

      const rvVoidHtml = isVoided
        ? `<div class="sec" style="background:#fef2f2;">
            <div class="grid">
              <div><div class="lbl">Void Reason</div><div class="val" style="color:#991b1b;">${escapeHtml(rvAck.voidReason || 'Voided by examination office')}</div></div>
              <div><div class="lbl">Voided At</div><div class="val mono">${escapeHtml(rvAck.voidedAt || '—')}</div></div>
              <div><div class="lbl">Voided By</div><div class="val">${escapeHtml(rvAck.voidedBy || '—')}</div></div>
              ${rvReplacement?.acknowledgement_no ? `<div><div class="lbl">Replaced By</div><div class="val mono">${escapeHtml(rvReplacement.acknowledgement_no)}</div></div>` : ''}
            </div>
          </div>`
        : '';

      const rvPapersHtml = rvAck.selectedPapers
        .map(
          (p, i) =>
            `<tr><td>${i + 1}</td><td class="mono">${escapeHtml(p.paperCode)}</td><td>${escapeHtml(p.paperName)} (Sem ${escapeHtml(p.semester)})</td><td>Rs ${escapeHtml(rvAck.feePerSubject)}</td></tr>`,
        )
        .join('');

      const rvHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(rvAck.acknowledgementNo)} — RGIL Verification</title><style>${baseCss}</style></head><body>
        <header class="bar"><h1>RGIL Academic Records</h1><p>Revaluation Fee Acknowledgement Verification</p></header>
        <main class="wrap"><div class="card">
          ${rvBanner}
          ${rvVoidHtml}
          <div class="sec"><div class="grid">
            <div><div class="lbl">Acknowledgement No</div><div class="val mono">${escapeHtml(rvAck.acknowledgementNo)}</div></div>
            <div><div class="lbl">Verification Token</div><div class="val mono">${escapeHtml(rvAck.verificationToken || '—')}</div></div>
            <div><div class="lbl">Issued At</div><div class="val mono">${escapeHtml(rvAck.issuedAt || '—')}</div></div>
            <div><div class="lbl">Student Name</div><div class="val">${escapeHtml(rvStuName || '—')}</div></div>
            <div><div class="lbl">Roll No</div><div class="val mono">${escapeHtml(rollDisplay)}</div></div>
            <div><div class="lbl">Programme / Batch</div><div class="val">${escapeHtml(course)}${batch ? ` · ${escapeHtml(batch)}` : ''}</div></div>
            <div><div class="lbl">Examination</div><div class="val">${escapeHtml(rvHeading)}</div></div>
            <div><div class="lbl">Total Revaluation Fee / Paid</div><div class="val">Rs ${escapeHtml(rvAck.totalFeeDue)} / Rs ${escapeHtml(rvAck.totalFeePaid)}</div></div>
            <div><div class="lbl">Receipts</div><div class="val mono">${escapeHtml((rvAck.receiptNos || []).join(', ') || '—')}</div></div>
            <div><div class="lbl">Transaction Ref</div><div class="val mono">${escapeHtml((rvAck.transactionIds || []).join(', ') || '—')}</div></div>
            ${rvAck.replacesAckNo ? `<div><div class="lbl">Replaces Voided Ack</div><div class="val mono">${escapeHtml(rvAck.replacesAckNo)}</div></div>` : ''}
          </div></div>
          ${
            rvPapersHtml
              ? `<div class="sec"><div class="lbl">Revaluation Subjects (${escapeHtml(rvAck.selectedPapers.length)})</div>
                  <table><thead><tr><th>No.</th><th>Code</th><th>Subject</th><th>Fee</th></tr></thead>
                  <tbody>${rvPapersHtml}</tbody></table></div>`
              : ''
          }
          <div class="sec">
            <form method="get" action="/verify">
              <input type="text" name="ack" placeholder="Check another Acknowledgement No or Token" required />
              <button type="submit">Verify</button>
            </form>
          </div>
        </div></main></body></html>`;

      return { statusCode: 200, html: rvHtml };
    }

    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NOT FOUND — Acknowledgement Verification</title><style>${baseCss}</style></head><body>
      <header class="bar"><h1>RGIL Academic Records</h1><p>Examination Fee Acknowledgement Verification</p></header>
      <main class="wrap"><div class="card">
        <div class="banner-missing">NOT FOUND — No acknowledgement matches "${escapeHtml(queryCode)}"</div>
        <div class="sec">
          <p style="margin:0 0 12px;font-size:13px;color:#374151;">Check the printed acknowledgement number or verification token and try again.</p>
          <form method="get" action="/verify">
            <input type="text" name="ack" value="${escapeHtml(queryCode)}" placeholder="Acknowledgement No or Token" required />
            <button type="submit">Verify Another</button>
          </form>
        </div>
      </div></main></body></html>`;
    return { statusCode: 404, html };
  }

  const ack = serializeAcknowledgementRow(row);
  let studentName = '';
  try {
    const parsed = JSON.parse(String(row.student_data_json || '{}')) as { fullName?: string };
    studentName = String(parsed.fullName || '');
  } catch {
    studentName = '';
  }

  const course = String(row.student_course || '');
  const batch = String(row.student_batch || '');
  const rollNo = redactAadhaarInString(String(row.student_reg_no || ack.rollNo || ''));
  const rollDisplay = rollNo || 'Register No: pending';
  const isVoided = ack.status === 'Voided';

  const regularSems = ack.regularSummary
    .filter((r) => r.feePaid > 0 || ack.totalFeePaid > 0)
    .map((r) => r.semester);
  const suppSems = ack.supplementarySummary
    .filter((s) => s.feePaid > 0)
    .map((s) => s.semester);
  const notifHeading = buildExamAcknowledgementHeading({
    course,
    rollNo,
    regularSemesters: regularSems,
    supplementarySemesters: suppSems,
    notification: {
      sessionLabel: String(row.session_label || ''),
      examSession: String(row.exam_session || ''),
      title: String(row.notification_title || ''),
      examStartDate: String(row.exam_start_date || ''),
    },
    issuedAt: ack.issuedAt,
  });

  const replacementRow = isVoided
    ? (db
        .prepare(
          `SELECT acknowledgement_no FROM exam_acknowledgements
           WHERE replaces_ack_id = ? AND status = 'Issued'
           ORDER BY issued_at DESC LIMIT 1`,
        )
        .get(ack.id) as unknown as { acknowledgement_no?: string } | undefined)
    : undefined;

  const regRowsHtml = ack.regularSummary
    .map(
      (r) =>
        `<tr><td>Regular Sem ${escapeHtml(r.semester)}</td><td>Rs ${escapeHtml(r.feeDue)}</td><td>Rs ${escapeHtml(r.feePaid)}</td><td class="mono">${escapeHtml((r.receiptNos || []).join(', ') || '—')}</td></tr>`,
    )
    .join('');
  const suppRowsHtml = ack.supplementarySummary
    .map(
      (s) =>
        `<tr><td>Supplementary Sem ${escapeHtml(s.semester)} (${escapeHtml(s.papers.length)} paper${s.papers.length === 1 ? '' : 's'})</td><td>Rs ${escapeHtml(s.feeDue)}</td><td>Rs ${escapeHtml(s.feePaid)}</td><td class="mono">${escapeHtml((s.receiptNos || []).join(', ') || '—')}</td></tr>`,
    )
    .join('');

  const bannerHtml = isVoided
    ? `<div class="banner-void">VOIDED — NOT VALID</div>`
    : `<div class="banner-valid">VALID ACKNOWLEDGEMENT${ack.isPartial ? ' (PARTIAL)' : ''}</div>`;

  const voidDetailsHtml = isVoided
    ? `<div class="sec" style="background:#fef2f2;">
        <div class="grid">
          <div><div class="lbl">Void Reason</div><div class="val" style="color:#991b1b;">${escapeHtml(ack.voidReason || 'Voided by examination office')}</div></div>
          <div><div class="lbl">Voided At</div><div class="val mono">${escapeHtml(ack.voidedAt || '—')}</div></div>
          <div><div class="lbl">Voided By</div><div class="val">${escapeHtml(ack.voidedBy || '—')}</div></div>
          ${replacementRow?.acknowledgement_no ? `<div><div class="lbl">Replaced By</div><div class="val mono">${escapeHtml(replacementRow.acknowledgement_no)}</div></div>` : ''}
        </div>
      </div>`
    : '';

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(ack.acknowledgementNo)} — RGIL Verification</title><style>${baseCss}</style></head><body>
    <header class="bar"><h1>RGIL Academic Records</h1><p>Examination Fee Acknowledgement Verification</p></header>
    <main class="wrap"><div class="card">
      ${bannerHtml}
      ${voidDetailsHtml}
      <div class="sec"><div class="grid">
        <div><div class="lbl">Acknowledgement No</div><div class="val mono">${escapeHtml(ack.acknowledgementNo)}</div></div>
        <div><div class="lbl">Verification Token</div><div class="val mono">${escapeHtml(ack.verificationToken || '—')}</div></div>
        <div><div class="lbl">Issued At</div><div class="val mono">${escapeHtml(ack.issuedAt || '—')}</div></div>
        <div><div class="lbl">Student Name</div><div class="val">${escapeHtml(studentName || '—')}</div></div>
        <div><div class="lbl">Roll No</div><div class="val mono">${escapeHtml(rollDisplay)}</div></div>
        <div><div class="lbl">Programme / Batch</div><div class="val">${escapeHtml(course)}${batch ? ` · ${escapeHtml(batch)}` : ''}</div></div>
        <div><div class="lbl">Examination</div><div class="val">${escapeHtml(notifHeading)}</div></div>
        <div><div class="lbl">Total Fee Due / Paid</div><div class="val">Rs ${escapeHtml(ack.totalFeeDue)} / Rs ${escapeHtml(ack.totalFeePaid)}</div></div>
        ${ack.replacesAckNo ? `<div><div class="lbl">Replaces Voided Ack</div><div class="val mono">${escapeHtml(ack.replacesAckNo)}</div></div>` : ''}
        ${ack.isPartial && ack.partialReason ? `<div><div class="lbl">Partial Reason</div><div class="val">${escapeHtml(ack.partialReason)}</div></div>` : ''}
      </div></div>
      ${
        regRowsHtml || suppRowsHtml
          ? `<div class="sec"><div class="lbl">Fee &amp; Registration Summary</div>
              <table><thead><tr><th>Component</th><th>Due</th><th>Paid</th><th>Receipts</th></tr></thead>
              <tbody>${regRowsHtml}${suppRowsHtml}</tbody></table></div>`
          : ''
      }
      <div class="sec">
        <form method="get" action="/verify">
          <input type="text" name="ack" placeholder="Check another Acknowledgement No or Token" required />
          <button type="submit">Verify</button>
        </form>
      </div>
    </div></main></body></html>`;

  return { statusCode: 200, html };
}

export function registerPublicVerifyRoutes(app: Express): void {
  const sendVerify = (req: Request, res: Response, rawCode: unknown) => {
    const { statusCode, html } = renderPublicVerifyHtml(String(rawCode ?? ''));
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.status(statusCode).send(html);
  };

  app.get('/verify', (req: Request, res: Response) => {
    const code = req.query.ack ?? req.query.token ?? req.query.code ?? '';
    sendVerify(req, res, code);
  });

  app.get('/verify/:code', (req: Request, res: Response) => {
    sendVerify(req, res, req.params.code ?? '');
  });
}

export function recalculateCandidateAllocations(params: {
  notificationId: string;
  studentId: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): ExamNotificationCandidatesResponse {
  const notif = getExamNotificationById(params.notificationId);
  if (!notif) {
    throw new Error('NOT_FOUND: Exam notification not found.');
  }
  if (notif.status === 'closed') {
    throw new Error(
      'BAD_REQUEST: Notification is closed; allocations are frozen. Re-open it or adjust manually.',
    );
  }
  const activeAck = db
    .prepare(
      `SELECT id, acknowledgement_no FROM exam_acknowledgements
       WHERE notification_id = ? AND student_id = ? AND status = 'Issued'
       LIMIT 1`,
    )
    .get(params.notificationId, params.studentId) as unknown as
    | { id: string; acknowledgement_no: string }
    | undefined;
  if (activeAck) {
    throw new Error(
      `CONFLICT: Active acknowledgement ${activeAck.acknowledgement_no} is already issued for this student. Void it before recalculating allocations.`,
    );
  }

  let touchedIds: string[] = [];
  runInTransaction(() => {
    touchedIds = matchFeesFastIntoExistingRegistrations({
      notification: notif,
      studentIds: [params.studentId],
      actorUsername: params.actor.username,
    });
    if (touchedIds.length > 0) {
      refreshExamFeeClassifications(touchedIds);
    } else {
      refreshExamFeeClassifications();
    }
    recordNotificationPaymentDelta(params.notificationId, [params.studentId]);
  });

  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: 'EXAM_CANDIDATE_ALLOCATIONS_RECALCULATED',
    target: `${params.notificationId}:${params.studentId}`,
    details: `Recalculated auto payment allocations for student ${params.studentId} in "${notif.title}" (${touchedIds.length} receipt(s) touched).`,
    ipAddress: params.ipAddress ?? null,
  });

  return buildNotificationCandidatesPayload(notif, {
    skipAutoSync: true,
    forceRefresh: true,
  });
}

export function confirmExamFeeAllocation(params: {
  allocationId: string;
  reason?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): { allocation: Record<string, unknown> } & ExamNotificationCandidatesResponse {
  const existing = db
    .prepare(`SELECT * FROM exam_fee_allocations WHERE id = ? AND status = 'active'`)
    .get(params.allocationId) as unknown as Record<string, unknown> | undefined;
  if (!existing) {
    throw new Error('NOT_FOUND: Active fee allocation not found.');
  }

  const notificationId = String(existing.notification_id);
  const studentId = String(existing.student_id);
  const registrationId = String(existing.registration_id);
  const examFeeId = String(existing.exam_fee_id);
  const notif = getExamNotificationById(notificationId);
  if (!notif) {
    throw new Error('NOT_FOUND: Parent exam notification not found.');
  }
  if (notif.status === 'closed') {
    throw new Error('BAD_REQUEST: Notification is closed; allocations are frozen.');
  }

  const cleanReason = safeTruncate(params.reason, 250) || 'Confirmed by staff';
  const nowIso = new Date().toISOString();

  runInTransaction(() => {
    db.prepare(
      `UPDATE exam_fee_allocations
       SET needs_confirmation = 0,
           confirmation_reason = '',
           confirmed_by = ?,
           confirmed_at = ?,
           notes = CASE WHEN ? != '' THEN ? ELSE notes END,
           updated_at = ?
       WHERE id = ? AND status = 'active'`,
    ).run(params.actor.username, nowIso, cleanReason, cleanReason, nowIso, params.allocationId);

    recalculateRegistrationRowStatus(registrationId, nowIso);
    tryAutoIssueAcknowledgementsForStudents({
      notificationId,
      studentIds: [studentId],
      ipAddress: params.ipAddress ?? null,
    });
  });

  refreshExamFeeClassifications([examFeeId]);
  recordNotificationPaymentDelta(notificationId, [studentId]);

  const savedRaw = db
    .prepare('SELECT * FROM exam_fee_allocations WHERE id = ?')
    .get(params.allocationId) as unknown as Record<string, unknown>;
  const allocation: Record<string, unknown> = {
    id: String(savedRaw.id),
    examFeeId: String(savedRaw.exam_fee_id),
    registrationId: String(savedRaw.registration_id),
    notificationId: String(savedRaw.notification_id),
    studentId: String(savedRaw.student_id),
    kind: String(savedRaw.kind),
    semester: Number(savedRaw.semester) || 0,
    allocatedAmount: Number(savedRaw.allocated_amount) || 0,
    matchMode: String(savedRaw.match_mode || 'auto'),
    needsConfirmation: Number(savedRaw.needs_confirmation) === 1,
    confirmedBy: String(savedRaw.confirmed_by || ''),
    confirmedAt: String(savedRaw.confirmed_at || ''),
    status: String(savedRaw.status || 'active'),
  };

  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: 'EXAM_FEE_ALLOCATION_CONFIRMED',
    target: params.allocationId,
    details: `Confirmed ₹${Number(existing.allocated_amount) || 0} allocation on ${String(existing.kind)} Sem ${Number(existing.semester) || 0}`,
    before: { needsConfirmation: Number(existing.needs_confirmation) === 1, confirmationReason: existing.confirmation_reason },
    after: allocation,
    reason: cleanReason,
    ipAddress: params.ipAddress ?? null,
  });

  publishExamLiveEvent({
    type: 'allocation_changed',
    notificationId,
    studentIds: [studentId],
    feeIds: [examFeeId],
  });

  const payload = buildNotificationCandidatesPayload(notif, {
    skipAutoSync: true,
    forceRefresh: true,
  });
  return { allocation, ...payload };
}

export function changeAllocationSemester(params: {
  allocationId: string;
  targetRegistrationId: string;
  reason?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): { allocation: Record<string, unknown> } & ExamNotificationCandidatesResponse {
  const existing = db
    .prepare(`SELECT * FROM exam_fee_allocations WHERE id = ? AND status = 'active'`)
    .get(params.allocationId) as unknown as Record<string, unknown> | undefined;
  if (!existing) {
    throw new Error('NOT_FOUND: Active fee allocation not found.');
  }

  const targetReg = db
    .prepare('SELECT * FROM exam_registrations WHERE id = ?')
    .get(params.targetRegistrationId) as unknown as Record<string, unknown> | undefined;
  if (!targetReg) {
    throw new Error('NOT_FOUND: Target exam registration component not found.');
  }

  const notificationId = String(existing.notification_id);
  const studentId = String(existing.student_id);
  if (String(targetReg.notification_id) !== notificationId || String(targetReg.student_id) !== studentId) {
    throw new Error('BAD_REQUEST: Target semester registration must belong to the same student and notification.');
  }
  if (String(targetReg.status) === 'Withdrawn') {
    throw new Error('BAD_REQUEST: Cannot assign a payment allocation to a Withdrawn registration.');
  }

  const notif = getExamNotificationById(notificationId);
  if (!notif) {
    throw new Error('NOT_FOUND: Parent exam notification not found.');
  }
  if (notif.status === 'closed') {
    throw new Error('BAD_REQUEST: Notification is closed; allocations are frozen.');
  }

  const activeFullAck = db
    .prepare(
      `SELECT id, acknowledgement_no FROM exam_acknowledgements
       WHERE notification_id = ? AND student_id = ? AND status = 'Issued' AND is_partial = 0
       LIMIT 1`,
    )
    .get(notificationId, studentId) as unknown as { id: string; acknowledgement_no: string } | undefined;
  if (activeFullAck) {
    throw new Error(
      `CONFLICT: Active acknowledgement ${activeFullAck.acknowledgement_no} is already issued for this student. Void it before reassigning semesters.`,
    );
  }

  const cleanReason =
    safeTruncate(params.reason, 250) ||
    `Staff assigned allocation to ${String(targetReg.kind)} Sem ${Number(targetReg.semester) || 0}`;
  const nowIso = new Date().toISOString();
  const prevRegId = String(existing.registration_id);
  const examFeeId = String(existing.exam_fee_id);
  let finalAllocId = params.allocationId;

  runInTransaction(() => {
    if (prevRegId === params.targetRegistrationId) {
      db.prepare(
        `UPDATE exam_fee_allocations
         SET match_mode = 'manual',
             needs_confirmation = 0,
             confirmation_reason = '',
             confirmed_by = ?,
             confirmed_at = ?,
             notes = ?,
             updated_at = ?
         WHERE id = ? AND status = 'active'`,
      ).run(params.actor.username, nowIso, cleanReason, nowIso, params.allocationId);
    } else {
      const mergeTarget = db
        .prepare(
          `SELECT id, allocated_amount FROM exam_fee_allocations
           WHERE exam_fee_id = ? AND registration_id = ? AND status = 'active' AND id != ?
           LIMIT 1`,
        )
        .get(examFeeId, params.targetRegistrationId, params.allocationId) as unknown as
        | { id: string; allocated_amount: number }
        | undefined;

      if (mergeTarget) {
        const mergedAmount = Number(
          ((Number(mergeTarget.allocated_amount) || 0) + (Number(existing.allocated_amount) || 0)).toFixed(2),
        );
        db.prepare(
          `UPDATE exam_fee_allocations
           SET allocated_amount = ?,
               match_mode = 'manual',
               needs_confirmation = 0,
               confirmation_reason = '',
               confirmed_by = ?,
               confirmed_at = ?,
               notes = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(
          mergedAmount,
          params.actor.username,
          nowIso,
          cleanReason,
          nowIso,
          mergeTarget.id,
        );
        db.prepare('DELETE FROM exam_fee_allocations WHERE id = ?').run(params.allocationId);
        finalAllocId = mergeTarget.id;
      } else {
        db.prepare(
          `UPDATE exam_fee_allocations
           SET registration_id = ?,
               kind = ?,
               semester = ?,
               match_mode = 'manual',
               needs_confirmation = 0,
               confirmation_reason = '',
               confirmed_by = ?,
               confirmed_at = ?,
               notes = ?,
               updated_at = ?
           WHERE id = ? AND status = 'active'`,
        ).run(
          params.targetRegistrationId,
          String(targetReg.kind),
          Number(targetReg.semester) || 0,
          params.actor.username,
          nowIso,
          cleanReason,
          nowIso,
          params.allocationId,
        );
      }
    }

    if (prevRegId !== params.targetRegistrationId) {
      recalculateRegistrationRowStatus(prevRegId, nowIso);
    }
    recalculateRegistrationRowStatus(params.targetRegistrationId, nowIso);
    tryAutoIssueAcknowledgementsForStudents({
      notificationId,
      studentIds: [studentId],
      ipAddress: params.ipAddress ?? null,
    });
  });

  refreshExamFeeClassifications([examFeeId]);
  recordNotificationPaymentDelta(notificationId, [studentId]);

  const savedRaw = db
    .prepare('SELECT * FROM exam_fee_allocations WHERE id = ?')
    .get(finalAllocId) as unknown as Record<string, unknown>;
  const allocation: Record<string, unknown> = savedRaw
    ? {
        id: String(savedRaw.id),
        examFeeId: String(savedRaw.exam_fee_id),
        registrationId: String(savedRaw.registration_id),
        notificationId: String(savedRaw.notification_id),
        studentId: String(savedRaw.student_id),
        kind: String(savedRaw.kind),
        semester: Number(savedRaw.semester) || 0,
        allocatedAmount: Number(savedRaw.allocated_amount) || 0,
        matchMode: String(savedRaw.match_mode || 'manual'),
        needsConfirmation: Number(savedRaw.needs_confirmation) === 1,
        confirmedBy: String(savedRaw.confirmed_by || ''),
        confirmedAt: String(savedRaw.confirmed_at || ''),
        status: String(savedRaw.status || 'active'),
      }
    : {};

  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: 'EXAM_FEE_ALLOCATION_SEMESTER_CHANGED',
    target: finalAllocId,
    details: `Assigned ₹${Number(existing.allocated_amount) || 0} to ${String(targetReg.kind)} Sem ${Number(targetReg.semester) || 0}`,
    before: { registrationId: prevRegId, kind: existing.kind, semester: existing.semester },
    after: allocation,
    reason: cleanReason,
    ipAddress: params.ipAddress ?? null,
  });

  publishExamLiveEvent({
    type: 'allocation_changed',
    notificationId,
    studentIds: [studentId],
    feeIds: [examFeeId],
  });

  const payload = buildNotificationCandidatesPayload(notif, {
    skipAutoSync: true,
    forceRefresh: true,
  });
  return { allocation, ...payload };
}

export function applyCrossTypeSurplusSuggestion(params: {
  notificationId: string;
  studentId: string;
  sourceFeeId: string;
  targetRegistrationId: string;
  amount?: number;
  reason?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  allocation: Record<string, unknown>;
  registrationStatus: ExamRegistrationStatus;
  feePaid: number;
} & ExamNotificationCandidatesResponse {
  const targetReg = db
    .prepare('SELECT id, notification_id, student_id FROM exam_registrations WHERE id = ?')
    .get(params.targetRegistrationId) as unknown as
    | { id: string; notification_id: string; student_id: string }
    | undefined;
  if (!targetReg) {
    throw new Error('NOT_FOUND: Target exam registration component not found.');
  }
  if (
    String(targetReg.notification_id) !== params.notificationId ||
    String(targetReg.student_id) !== params.studentId
  ) {
    throw new Error('BAD_REQUEST: Target registration does not match this student and notification.');
  }

  const res = attachExamFeeToRegistration({
    examFeeId: params.sourceFeeId,
    registrationId: params.targetRegistrationId,
    amount: params.amount,
    reason:
      safeTruncate(params.reason, 250) ||
      'Applied cross-type surplus receipt balance to unpaid component',
    actor: params.actor,
    ipAddress: params.ipAddress,
  });

  const notif = getExamNotificationById(params.notificationId)!;
  const payload = buildNotificationCandidatesPayload(notif, {
    skipAutoSync: true,
    forceRefresh: true,
  });
  return {
    ...res,
    ...payload,
  };
}

export function computeReconcilePreviewAllOpen(): ReconcilePreviewResult & {
  byNotification: ReconcilePreviewResult[];
} {
  const openNotifs = getAllExamNotifications('active')
    .filter((n) => n.status === 'open')
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

  const byNotification: ReconcilePreviewResult[] = [];
  for (const n of openNotifs) {
    const p = computeReconcilePreview(n.id);
    if (p) byNotification.push(p);
  }

  const protectedMap = new Map<
    string,
    { studentId: string; rollNo: string; fullName: string; acknowledgementNo: string }
  >();
  for (const p of byNotification) {
    for (const st of p.protectedIssuedAckStudents || []) {
      if (!protectedMap.has(st.studentId)) {
        protectedMap.set(st.studentId, st);
      }
    }
  }

  const summaryLines: string[] = [];
  if (byNotification.length === 0) {
    summaryLines.push('No open exam notifications found to preview.');
  } else {
    for (const p of byNotification) {
      summaryLines.push(`${p.notificationTitle}: ${p.summaryLines.join(' ')}`);
    }
  }

  return {
    notificationId: 'all_open',
    notificationTitle: `All Open Notifications (${byNotification.length})`,
    applyFrom: '',
    windowEndDate: '',
    isWindowConfigured: byNotification.some((p) => p.isWindowConfigured),
    hasChanges: byNotification.some((p) => p.hasChanges),
    receiptsBecomingHistorical: byNotification.reduce((s, p) => s + p.receiptsBecomingHistorical, 0),
    receiptsAllocatedCount: byNotification.reduce((s, p) => s + p.receiptsAllocatedCount, 0),
    receiptsUnlinkedTotal: byNotification.reduce((s, p) => s + p.receiptsUnlinkedTotal, 0),
    allocationsTrimmedCount: byNotification.reduce((s, p) => s + p.allocationsTrimmedCount, 0),
    studentsPaidToNotPaid: byNotification.reduce((s, p) => s + p.studentsPaidToNotPaid, 0),
    studentsNotPaidToPaid: byNotification.reduce((s, p) => s + p.studentsNotPaidToPaid, 0),
    studentsFeeReduced: byNotification.reduce((s, p) => s + p.studentsFeeReduced, 0),
    issuedAckConflictsCount: byNotification.reduce((s, p) => s + p.issuedAckConflictsCount, 0),
    protectedIssuedAckStudents: Array.from(protectedMap.values()),
    summaryLines,
    affectedReceipts: byNotification.flatMap((p) => p.affectedReceipts),
    affectedStudents: byNotification.flatMap((p) => p.affectedStudents),
    issuedAckConflicts: byNotification.flatMap((p) => p.issuedAckConflicts),
    byNotification,
  };
}

export function applyReconcileAllOpenWithBatch(params: {
  actor: { id: string | null; username: string; role: string };
  reason?: string;
  ipAddress?: string | null;
}): {
  batchIds: string[];
  results: Array<{ notificationId: string; notificationTitle: string; batchId: string | null }>;
  preview: ReconcilePreviewResult & { byNotification: ReconcilePreviewResult[] };
} {
  const openNotifs = getAllExamNotifications('active')
    .filter((n) => n.status === 'open')
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

  const batchIds: string[] = [];
  const results: Array<{ notificationId: string; notificationTitle: string; batchId: string | null }> = [];
  for (const n of openNotifs) {
    const res = applyReconcileWithBatch({
      notificationId: n.id,
      actor: params.actor,
      reason: params.reason || 'Multi-notification payment reconciliation',
      ipAddress: params.ipAddress,
    });
    if (res.batchId) batchIds.push(res.batchId);
    results.push({
      notificationId: n.id,
      notificationTitle: n.title,
      batchId: res.batchId,
    });
  }

  return {
    batchIds,
    results,
    preview: computeReconcilePreviewAllOpen(),
  };
}

export function previewReadyAcknowledgements(notificationId: string): ReadyAckPreviewResult {
  const notif = getExamNotificationById(notificationId);
  if (!notif) {
    throw new Error('NOT_FOUND: Exam notification not found.');
  }

  const payload = buildNotificationCandidatesPayload(notif, {
    skipAutoSync: true,
    forceRefresh: true,
  });
  const combinedList = payload.combined || [];
  const readyCandidates = combinedList.filter(
    (c) =>
      Boolean(c.readyToIssueReason) &&
      !c.acknowledgement &&
      !c.voidedAcknowledgement &&
      c.overallStatus === 'Paid' &&
      !c.autoIssueBlockedReason,
  );

  const completingAtByStu = new Map<string, string>();
  if (readyCandidates.length > 0) {
    const stuIds = readyCandidates.map((c) => c.studentId);
    const ph = stuIds.map(() => '?').join(', ');
    const tsRows = db
      .prepare(
        `SELECT efa.student_id,
                MAX(
                  CASE
                    WHEN COALESCE(NULLIF(efa.confirmed_at, ''), CASE WHEN efa.match_mode = 'manual' THEN efa.updated_at ELSE '' END)
                       > COALESCE(NULLIF(ef.received_at, ''), NULLIF(ef.synced_at, ''), ef.created_at, efa.created_at)
                    THEN COALESCE(NULLIF(efa.confirmed_at, ''), CASE WHEN efa.match_mode = 'manual' THEN efa.updated_at ELSE '' END)
                    ELSE COALESCE(NULLIF(ef.received_at, ''), NULLIF(ef.synced_at, ''), ef.created_at, efa.created_at)
                  END
                ) AS completing_at
         FROM exam_fee_allocations efa
         INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
         WHERE efa.notification_id = ?
           AND efa.student_id IN (${ph})
           AND efa.status = 'active'
           AND ef.deleted_at IS NULL
           AND COALESCE(ef.classification, '') != 'Ignored'
         GROUP BY efa.student_id`,
      )
      .all(notificationId, ...stuIds) as unknown as Array<{
      student_id: string;
      completing_at: string | null;
    }>;
    for (const r of tsRows) {
      completingAtByStu.set(String(r.student_id), String(r.completing_at || ''));
    }
  }

  const items: ReadyAckPreviewItem[] = readyCandidates.map((c) => ({
    studentId: c.studentId,
    regNo: c.regNo,
    fullName: c.fullName,
    course: c.course,
    batch: c.batch,
    feeDue: c.feeDue,
    feePaid: c.feePaid,
    reason: c.readyToIssueReason || 'Ready to issue',
    completedAt: completingAtByStu.get(c.studentId) || '',
    isReissueFromVoided: false,
  }));

  return {
    notificationId: notif.id,
    notificationTitle: notif.title,
    readyCount: items.length,
    items,
  };
}

export function issueReadyAcknowledgements(params: {
  notificationId: string;
  studentIds?: string[];
  confirm?: boolean;
  reason?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  issuedCount: number;
  issuedAcknowledgements: ExamAcknowledgementRecord[];
} & ExamNotificationCandidatesResponse {
  if (params.confirm !== true) {
    throw new Error(
      'BAD_REQUEST: Explicit confirmation (confirm: true) is required before batch-issuing ready acknowledgements.',
    );
  }
  const notif = getExamNotificationById(params.notificationId);
  if (!notif) {
    throw new Error('NOT_FOUND: Exam notification not found.');
  }
  if (notif.status !== 'open') {
    throw new Error('BAD_REQUEST: Ready acknowledgements can only be batch-issued on open notifications.');
  }

  const filterIds = Array.isArray(params.studentIds) && params.studentIds.length > 0
    ? new Set(params.studentIds.map((s) => safeTruncate(s, 100)).filter(Boolean))
    : null;

  const initialPayload = buildNotificationCandidatesPayload(notif, {
    skipAutoSync: true,
    forceRefresh: true,
  });
  const eligible = (initialPayload.combined || []).filter(
    (c) =>
      Boolean(c.readyToIssueReason) &&
      !c.acknowledgement &&
      !c.voidedAcknowledgement &&
      c.overallStatus === 'Paid' &&
      !c.autoIssueBlockedReason &&
      (!filterIds || filterIds.has(c.studentId)),
  );

  const cleanReason =
    safeTruncate(params.reason, 250) || 'Batch-issued paid backlog acknowledgements';
  const issuedAcknowledgements: ExamAcknowledgementRecord[] = [];

  for (const c of eligible) {
    const ack = issueNotificationAcknowledgement({
      notificationId: notif.id,
      studentId: c.studentId,
      partial: false,
      reason: cleanReason,
      actor: params.actor,
      ipAddress: params.ipAddress,
      skipSync: true,
      precomputedCombined: c,
    });
    issuedAcknowledgements.push(ack);
  }

  if (issuedAcknowledgements.length > 0) {
    writeAuditLog({
      actorId: params.actor.id,
      actorUsername: params.actor.username,
      actorRole: params.actor.role,
      action: 'EXAM_READY_ACKNOWLEDGEMENTS_BATCH_ISSUED',
      target: notif.id,
      details: `Batch-issued ${issuedAcknowledgements.length} ready acknowledgement(s) for "${notif.title}"`,
      after: {
        issuedCount: issuedAcknowledgements.length,
        acknowledgementNos: issuedAcknowledgements.map((a) => a.acknowledgementNo),
      },
      reason: cleanReason,
      ipAddress: params.ipAddress ?? null,
    });
  }

  const updatedPayload = buildNotificationCandidatesPayload(notif, {
    skipAutoSync: true,
    forceRefresh: true,
  });
  return {
    issuedCount: issuedAcknowledgements.length,
    issuedAcknowledgements,
    ...updatedPayload,
  };
}

interface CounterResolvedStudent {
  id: string;
  regNo: string;
  admissionNo: string;
  fullName: string;
  fatherName: string;
  course: string;
  batch: string;
  status: string;
  aadhaarMasked: string;
}

function resolveStudentForCounterQuery(params: {
  studentId?: string;
  rollNo?: string;
  regNo?: string;
  aadhaarNo?: string;
  receiptNo?: string;
}): CounterResolvedStudent | null {
  const selectSql = `SELECT id, reg_no, admission_no, course, batch, status, aadhaar_last4, data_json
                     FROM students
                     WHERE deleted = 0`;
  const hydrate = (row: Record<string, unknown>): CounterResolvedStudent => {
    let fullName = '';
    let fatherName = '';
    try {
      const parsed = JSON.parse(String(row.data_json || '{}')) as {
        fullName?: string;
        fatherName?: string;
      };
      fullName = String(parsed.fullName || '');
      fatherName = String(parsed.fatherName || '');
    } catch {
      fullName = '';
      fatherName = '';
    }
    const last4 = String(row.aadhaar_last4 || '').trim();
    return {
      id: String(row.id),
      regNo: String(row.reg_no || '').trim(),
      admissionNo: String(row.admission_no || '').trim(),
      fullName,
      fatherName,
      course: String(row.course || ''),
      batch: String(row.batch || ''),
      status: String(row.status || 'Active'),
      aadhaarMasked: last4 ? maskAadhaar(last4) : '',
    };
  };

  const cleanStuId = safeTruncate(params.studentId, 100);
  if (cleanStuId) {
    const byId = db.prepare(`${selectSql} AND id = ? LIMIT 1`).get(cleanStuId) as unknown as
      | Record<string, unknown>
      | undefined;
    if (byId) return hydrate(byId);
  }

  const lookupByIdentifier = (type: 'register_no' | 'fee_counter_roll' | 'admission_no' | 'aadhaar' | 'aadhaar_variant', raw: string) => {
    const h = computeIdentifierLookupHash(type, raw);
    if (!h) return null;
    const row = db
      .prepare(
        `SELECT s.id, s.reg_no, s.admission_no, s.course, s.batch, s.status, s.aadhaar_last4, s.data_json
         FROM identifiers i
         INNER JOIN students s ON s.id = i.student_id
         WHERE i.type = ? AND i.lookup_hash = ? AND s.deleted = 0
         LIMIT 1`,
      )
      .get(type, h) as unknown as Record<string, unknown> | undefined;
    return row ? hydrate(row) : null;
  };

  const cleanAadhaar = safeTruncate(params.aadhaarNo, 40);
  if (cleanAadhaar) {
    const digits12 = extractTwelveDigits(cleanAadhaar) || cleanAadhaar;
    const matchAadhaar =
      lookupByIdentifier('aadhaar', digits12) ||
      lookupByIdentifier('aadhaar_variant', digits12);
    if (matchAadhaar) return matchAadhaar;
  }

  const rawRoll = safeTruncate(params.regNo || params.rollNo, 60);
  if (rawRoll) {
    const cleanRoll = cleanRollMatch(rawRoll);
    if (cleanRoll) {
      const exactRow = db
        .prepare(
          `${selectSql}
             AND (reg_no = ? OR admission_no = ? OR id = ?)
           LIMIT 1`,
        )
        .get(rawRoll, rawRoll, rawRoll) as unknown as Record<string, unknown> | undefined;
      if (exactRow) return hydrate(exactRow);

      const normRow = db
        .prepare(
          `${selectSql}
             AND (UPPER(REPLACE(COALESCE(reg_no, ''), ' ', '')) = ?
               OR UPPER(REPLACE(COALESCE(admission_no, ''), ' ', '')) = ?
               OR UPPER(REPLACE(id, ' ', '')) = ?)
           LIMIT 1`,
        )
        .get(cleanRoll, cleanRoll, cleanRoll) as unknown as Record<string, unknown> | undefined;
      if (normRow) return hydrate(normRow);
    }

    const byIdTable =
      lookupByIdentifier('register_no', rawRoll) ||
      lookupByIdentifier('fee_counter_roll', rawRoll) ||
      lookupByIdentifier('admission_no', rawRoll);
    if (byIdTable) return byIdTable;

    const d12 = extractTwelveDigits(rawRoll);
    if (d12) {
      const by12 =
        lookupByIdentifier('aadhaar', d12) ||
        lookupByIdentifier('aadhaar_variant', d12);
      if (by12) return by12;
    }
  }

  const cleanReceiptNo = safeTruncate(params.receiptNo, 80);
  if (cleanReceiptNo) {
    const feeRow = db
      .prepare(
        `SELECT matched_student_id, roll_no
         FROM exam_fees
         WHERE deleted_at IS NULL
           AND (receipt_no = ? OR UPPER(TRIM(receipt_no)) = UPPER(?))
         ORDER BY matched DESC, received_at DESC, created_at DESC
         LIMIT 1`,
      )
      .get(cleanReceiptNo, cleanReceiptNo) as unknown as
      | { matched_student_id?: string; roll_no?: string }
      | undefined;
    if (feeRow) {
      const matchedStuId = safeTruncate(feeRow.matched_student_id, 100);
      if (matchedStuId) {
        const byId = db.prepare(`${selectSql} AND id = ? LIMIT 1`).get(matchedStuId) as unknown as
          | Record<string, unknown>
          | undefined;
        if (byId) return hydrate(byId);
      }
      const feeRoll = safeTruncate(feeRow.roll_no, 60);
      if (feeRoll) {
        const viaRoll = resolveStudentForCounterQuery({ rollNo: feeRoll });
        if (viaRoll) return viaRoll;
      }
    }
  }

  return null;
}

function pickNotificationForCounterQuery(
  studentId: string,
  requestedNotificationId?: string,
  receiptNo?: string,
): ExamNotificationRecord | null {
  const cleanNotifId = safeTruncate(requestedNotificationId, 100);
  if (cleanNotifId) {
    return getExamNotificationById(cleanNotifId);
  }

  const cleanReceiptNo = safeTruncate(receiptNo, 80);
  if (cleanReceiptNo) {
    const allocNotifRow = db
      .prepare(
        `SELECT efa.notification_id
         FROM exam_fee_allocations efa
         INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
         INNER JOIN exam_notifications en ON en.id = efa.notification_id
         WHERE ef.deleted_at IS NULL
           AND (ef.receipt_no = ? OR UPPER(TRIM(ef.receipt_no)) = UPPER(?))
           AND efa.student_id = ?
           AND efa.status = 'active'
           AND en.deleted_at IS NULL
         ORDER BY CASE WHEN en.status = 'open' THEN 0 WHEN en.status = 'draft' THEN 1 ELSE 2 END ASC,
                  efa.created_at DESC
         LIMIT 1`,
      )
      .get(cleanReceiptNo, cleanReceiptNo, studentId) as unknown as
      | { notification_id: string }
      | undefined;
    if (allocNotifRow) {
      const n = getExamNotificationById(String(allocNotifRow.notification_id));
      if (n) return n;
    }
  }

  const ackNotifRow = db
    .prepare(
      `SELECT ack.notification_id
       FROM exam_acknowledgements ack
       INNER JOIN exam_notifications en ON en.id = ack.notification_id
       WHERE ack.student_id = ? AND en.deleted_at IS NULL AND en.status = 'open'
       ORDER BY CASE WHEN ack.status = 'Issued' THEN 0 ELSE 1 END, ack.issued_at DESC
       LIMIT 1`,
    )
    .get(studentId) as unknown as { notification_id: string } | undefined;
  if (ackNotifRow) {
    const n = getExamNotificationById(String(ackNotifRow.notification_id));
    if (n) return n;
  }

  const regNotifRow = db
    .prepare(
      `SELECT er.notification_id
       FROM exam_registrations er
       INNER JOIN exam_notifications en ON en.id = er.notification_id
       WHERE er.student_id = ? AND en.deleted_at IS NULL AND en.status = 'open' AND er.status != 'Withdrawn'
       ORDER BY en.created_at DESC
       LIMIT 1`,
    )
    .get(studentId) as unknown as { notification_id: string } | undefined;
  if (regNotifRow) {
    const n = getExamNotificationById(String(regNotifRow.notification_id));
    if (n) return n;
  }

  const allActive = getAllExamNotifications('active');
  return allActive.find((n) => n.status === 'open') || allActive[0] || null;
}

export function buildCounterAcknowledgementStatus(params: {
  studentId?: string;
  rollNo?: string;
  regNo?: string;
  aadhaarNo?: string;
  receiptNo?: string;
  notificationId?: string;
}): {
  ok: boolean;
  status: 'issued' | 'voided' | 'not_issued' | 'not_found';
  state: 'issued' | 'ready' | 'voided' | 'not_ready' | 'not_found';
  can_issue: boolean;
  message: string;
  readyToPrint: boolean;
  canCounterIssue: boolean;
  student: CounterResolvedStudent | null;
  notification: {
    id: string;
    reference: string;
    title: string;
    sessionLabel: string;
    status: ExamNotificationStatus;
    examStartDate: string;
  } | null;
  acknowledgement: ExamAcknowledgementRecord | null;
  revaluationAcknowledgement?: RevaluationAcknowledgementRecord | null;
  voidedAcknowledgement: ExamAcknowledgementRecord | null;
  candidateSummary: {
    overallStatus: string;
    feeDue: number;
    feePaid: number;
    balance: number;
    autoIssueBlockedReason: string;
    readyToIssueReason: string;
  } | null;
} {
  const canCounterIssue = process.env.COUNTER_CAN_ISSUE_ACK === 'true';
  const student = resolveStudentForCounterQuery(params);
  if (!student) {
    let notFoundMsg = 'Student record not found.';
    const cleanReceiptNo = safeTruncate(params.receiptNo, 80);
    if (cleanReceiptNo) {
      const feeExists = db
        .prepare(
          `SELECT id, matched FROM exam_fees WHERE deleted_at IS NULL AND (receipt_no = ? OR UPPER(TRIM(receipt_no)) = UPPER(?)) LIMIT 1`,
        )
        .get(cleanReceiptNo, cleanReceiptNo) as unknown as { id: string; matched: number } | undefined;
      notFoundMsg = feeExists
        ? 'Receipt received; student match is pending review in Records app.'
        : `Receipt "${cleanReceiptNo}" or student record not found in Records app.`;
    }
    return {
      ok: true,
      status: 'not_found',
      state: 'not_found',
      can_issue: false,
      message: notFoundMsg,
      readyToPrint: false,
      canCounterIssue,
      student: null,
      notification: null,
      acknowledgement: null,
      revaluationAcknowledgement: null,
      voidedAcknowledgement: null,
      candidateSummary: null,
    };
  }

  // Check if receiptNo specifically targets a Revaluation fee / allocation
  const cleanReceiptNo = safeTruncate(params.receiptNo, 80);
  if (cleanReceiptNo) {
    const rvAllocRow = db
      .prepare(
        `SELECT rpa.application_id, ra.notification_id
         FROM revaluation_payment_allocations rpa
         INNER JOIN exam_fees ef ON ef.id = rpa.exam_fee_id
         INNER JOIN revaluation_applications ra ON ra.id = rpa.application_id
         WHERE ef.deleted_at IS NULL
           AND (ef.receipt_no = ? OR UPPER(TRIM(ef.receipt_no)) = UPPER(?))
           AND ra.student_id = ?
           AND rpa.status = 'active'
         ORDER BY rpa.created_at DESC
         LIMIT 1`,
      )
      .get(cleanReceiptNo, cleanReceiptNo, student.id) as unknown as
      | { application_id: string; notification_id: string }
      | undefined;

    const rvFeeTypeRow = !rvAllocRow
      ? (db
          .prepare(
            `SELECT id, fee_type
             FROM exam_fees
             WHERE deleted_at IS NULL
               AND (receipt_no = ? OR UPPER(TRIM(receipt_no)) = UPPER(?))
               AND matched_student_id = ?
             ORDER BY received_at DESC, created_at DESC
             LIMIT 1`,
          )
          .get(cleanReceiptNo, cleanReceiptNo, student.id) as unknown as
          | { id: string; fee_type: string }
          | undefined)
      : undefined;

    if (rvAllocRow || (rvFeeTypeRow && String(rvFeeTypeRow.fee_type) === 'Revaluation')) {
      const rvNotif = rvAllocRow
        ? getExamNotificationById(String(rvAllocRow.notification_id))
        : pickNotificationForCounterQuery(student.id, params.notificationId, cleanReceiptNo);
      const rvRow = rvAllocRow
        ? (db
            .prepare(
              `SELECT * FROM revaluation_acknowledgements
               WHERE application_id = ? AND status = 'Issued'
               ORDER BY issued_at DESC
               LIMIT 1`,
            )
            .get(String(rvAllocRow.application_id)) as unknown as Record<string, unknown> | undefined)
        : (db
            .prepare(
              `SELECT * FROM revaluation_acknowledgements
               WHERE student_id = ? AND status = 'Issued'
               ORDER BY issued_at DESC
               LIMIT 1`,
            )
            .get(student.id) as unknown as Record<string, unknown> | undefined);

      if (rvRow) {
        const rvAck = serializeRevaluationAckRow(rvRow);
        if (student.regNo && (isAckRollPending(rvAck.rollNo) || /^pending$/i.test(rvAck.rollNo))) {
          rvAck.rollNo = student.regNo;
        }
        const resolvedNotif = rvNotif || getExamNotificationById(rvAck.notificationId);
        if (resolvedNotif) {
          return {
            ok: true,
            status: 'issued',
            state: 'issued',
            can_issue: false,
            message: 'Revaluation acknowledgement is ready to print.',
            readyToPrint: true,
            canCounterIssue,
            student,
            notification: {
              id: resolvedNotif.id,
              reference: resolvedNotif.reference,
              title: resolvedNotif.title,
              sessionLabel: resolvedNotif.sessionLabel,
              status: resolvedNotif.status,
              examStartDate: resolvedNotif.examStartDate,
            },
            acknowledgement: null,
            revaluationAcknowledgement: rvAck,
            voidedAcknowledgement: null,
            candidateSummary: null,
          };
        }
      }

      return {
        ok: true,
        status: 'not_issued',
        state: 'not_ready',
        can_issue: false,
        message: 'Revaluation acknowledgement must be issued from Records app after paper selection.',
        readyToPrint: false,
        canCounterIssue,
        student,
        notification: rvNotif
          ? {
              id: rvNotif.id,
              reference: rvNotif.reference,
              title: rvNotif.title,
              sessionLabel: rvNotif.sessionLabel,
              status: rvNotif.status,
              examStartDate: rvNotif.examStartDate,
            }
          : null,
        acknowledgement: null,
        revaluationAcknowledgement: null,
        voidedAcknowledgement: null,
        candidateSummary: null,
      };
    }
  }

  const notif = pickNotificationForCounterQuery(student.id, params.notificationId, params.receiptNo);
  if (!notif) {
    return {
      ok: true,
      status: 'not_found',
      state: 'not_found',
      can_issue: false,
      message: 'No active exam notification found for this student.',
      readyToPrint: false,
      canCounterIssue,
      student,
      notification: null,
      acknowledgement: null,
      revaluationAcknowledgement: null,
      voidedAcknowledgement: null,
      candidateSummary: null,
    };
  }

  const notifDto = {
    id: notif.id,
    reference: notif.reference,
    title: notif.title,
    sessionLabel: notif.sessionLabel,
    status: notif.status,
    examStartDate: notif.examStartDate,
  };

  const issuedRow = db
    .prepare(
      `SELECT * FROM exam_acknowledgements
       WHERE notification_id = ? AND student_id = ? AND status = 'Issued'
       ORDER BY issued_at DESC
       LIMIT 1`,
    )
    .get(notif.id, student.id) as unknown as Record<string, unknown> | undefined;
  const voidedRow = db
    .prepare(
      `SELECT * FROM exam_acknowledgements
       WHERE notification_id = ? AND student_id = ? AND status = 'Voided' AND COALESCE(hidden_at, '') = ''
       ORDER BY voided_at DESC, issued_at DESC
       LIMIT 1`,
    )
    .get(notif.id, student.id) as unknown as Record<string, unknown> | undefined;

  const issuedAck = issuedRow ? serializeAcknowledgementRow(issuedRow) : null;
  if (issuedAck) {
    issuedAck.rollNo = redactAadhaarInString(issuedAck.rollNo);
    if (
      issuedAck.status === 'Issued' &&
      student.regNo &&
      (isAckRollPending(issuedAck.rollNo) || /^pending$/i.test(issuedAck.rollNo))
    ) {
      issuedAck.rollNo = student.regNo;
    }
  }
  const voidedAck = voidedRow ? serializeAcknowledgementRow(voidedRow) : null;
  if (voidedAck) {
    voidedAck.rollNo = redactAadhaarInString(voidedAck.rollNo);
  }

  const comb =
    buildCombinedCandidatesForStudentIds(notif, [student.id]).find(
      (c) => c.studentId === student.id,
    ) || null;

  const status: 'issued' | 'voided' | 'not_issued' = issuedAck
    ? 'issued'
    : voidedAck
      ? 'voided'
      : 'not_issued';
  const isReady = Boolean(comb && comb.overallStatus === 'Paid' && !comb.autoIssueBlockedReason);
  const state: 'issued' | 'ready' | 'voided' | 'not_ready' =
    status === 'issued'
      ? 'issued'
      : status === 'voided'
        ? 'voided'
        : isReady
          ? 'ready'
          : 'not_ready';
  const can_issue = state === 'ready' ? canCounterIssue : false;
  const message =
    state === 'issued'
      ? 'Acknowledgement is ready to print.'
      : state === 'voided'
        ? voidedAck
          ? `Acknowledgement ${voidedAck.acknowledgementNo} is voided (${voidedAck.voidReason || 'Voided by office'}).`
          : 'Previous acknowledgement was voided.'
        : state === 'ready'
          ? canCounterIssue
            ? 'Ready to issue acknowledgement.'
            : 'Full fee paid; issue acknowledgement from Records app or enable counter issuing.'
          : comb?.autoIssueBlockedReason ||
            (comb && comb.balance > 0
              ? `Fee balance Rs ${comb.balance} remaining.`
              : 'Acknowledgement is not ready yet.');

  return {
    ok: true,
    status,
    state,
    can_issue,
    message,
    readyToPrint: Boolean(issuedAck),
    canCounterIssue,
    student,
    notification: notifDto,
    acknowledgement: issuedAck,
    revaluationAcknowledgement: null,
    voidedAcknowledgement: voidedAck,
    candidateSummary: comb
      ? {
          overallStatus: comb.overallStatus,
          feeDue: comb.feeDue,
          feePaid: comb.feePaid,
          balance: comb.balance,
          autoIssueBlockedReason: comb.autoIssueBlockedReason || '',
          readyToIssueReason: comb.readyToIssueReason || '',
        }
      : null,
  };
}

let cachedRgilLogoDataUri: string | null = null;
function getEmbeddedRgilLogoDataUri(): string {
  if (cachedRgilLogoDataUri !== null) return cachedRgilLogoDataUri;
  const candidates = [
    path.resolve(process.cwd(), 'public', 'assets', 'rgil-logo.png'),
    path.resolve(process.cwd(), 'dist', 'assets', 'rgil-logo.png'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const buf = fs.readFileSync(p);
        if (buf.length > 0) {
          cachedRgilLogoDataUri = `data:image/png;base64,${buf.toString('base64')}`;
          return cachedRgilLogoDataUri;
        }
      }
    } catch {
      // ignore missing/unreadable logo
    }
  }
  cachedRgilLogoDataUri = '';
  return cachedRgilLogoDataUri;
}

function formatCounterAckInr(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) return '₹0';
  const num = Number(amount);
  return `₹${num.toLocaleString('en-IN', {
    minimumFractionDigits: num % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function renderCounterAcknowledgementPrintSlip(params: {
  studentId?: string;
  rollNo?: string;
  regNo?: string;
  aadhaarNo?: string;
  receiptNo?: string;
  notificationId?: string;
}): { statusCode: number; html: string } {
  const statusData = buildCounterAcknowledgementStatus(params);
  const ack = statusData.acknowledgement;
  const rvAck = statusData.revaluationAcknowledgement || null;
  const activeAck = rvAck || ack;

  if (!statusData.student || !statusData.notification || !activeAck) {
    const reason = !statusData.student
      ? statusData.message || 'Student record not found.'
      : !statusData.notification
        ? 'No exam notification found.'
        : statusData.voidedAcknowledgement
          ? `Acknowledgement ${escapeHtml(statusData.voidedAcknowledgement.acknowledgementNo)} is VOIDED (${escapeHtml(statusData.voidedAcknowledgement.voidReason || 'Voided by office')}).`
          : statusData.message ||
            statusData.candidateSummary?.autoIssueBlockedReason ||
            'Acknowledgement has not been issued yet for this student.';
    return {
      statusCode: 404,
      html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Acknowledgement Not Available — RGIL Academic Records</title></head><body style="font-family:system-ui,sans-serif;padding:32px;max-width:680px;margin:0 auto;color:#111827;"><h1 style="font-size:18px;margin-bottom:8px;">Acknowledgement Slip Not Ready</h1><p style="color:#4b5563;font-size:14px;">${escapeHtml(reason)}</p></body></html>`,
    };
  }

  const student = statusData.student;
  const notif = statusData.notification;
  const notifRow = getExamNotificationById(notif.id);
  const isRevaluation = Boolean(rvAck);
  const receiptLabel = isRevaluation ? 'Revaluation Fee Receipt' : 'Examination Fee Receipt';

  const paidRegular = ack
    ? getPaidRegularComponents(ack.regularSummary, ack.totalFeePaid)
    : [];
  const paidSupp = ack
    ? getPaidSupplementaryComponents(ack.supplementarySummary, ack.totalFeePaid)
    : [];

  const rollRaw = String(activeAck.rollNo || '').trim();
  const rollIsPending =
    isAckRollPending(rollRaw) || /^pending$/i.test(rollRaw);
  const rollDisplay = rollIsPending ? 'Register No: pending' : rollRaw;

  const cleanCourse = formatAckCourseOnly(student.course);
  const courseWithBatch =
    student.batch && cleanCourse !== '—'
      ? `${cleanCourse} (${student.batch})`
      : student.batch || cleanCourse;
  const amountWords = amountToIndianWords(activeAck.totalFeePaid);
  const issueDateStr = formatAckDate(activeAck.issuedAt);
  const academicYear = deriveAckAcademicYear(
    notif.sessionLabel,
    notif.examStartDate,
    activeAck.issuedAt,
  );

  const dynamicExamHeading = rvAck
    ? buildRevaluationAcknowledgementHeading({
        course: student.course,
        rollNo: rvAck.rollNo,
        semesters: rvAck.semesters,
        notification: {
          sessionLabel: notif.sessionLabel,
          examSession: notifRow?.examStartDate || '',
          title: notif.title,
          examStartDate: notif.examStartDate,
        },
        issuedAt: rvAck.issuedAt,
      })
    : buildExamAcknowledgementHeading({
        course: student.course,
        rollNo: ack?.rollNo,
        regularSemesters: paidRegular.map((r) => r.semester),
        supplementarySemesters: paidSupp.map((s) => s.semester),
        notification: {
          sessionLabel: notif.sessionLabel,
          examSession: notifRow?.examStartDate || '',
          title: notif.title,
          examStartDate: notif.examStartDate,
        },
        issuedAt: ack?.issuedAt,
      });

  const paidSections: Array<{
    heading: string;
    papers: Array<{ paperCode: string; paperName: string }>;
  }> = rvAck
    ? (rvAck.semesterSummary || []).map((sec) => ({
        heading: `Revaluation Subject (Semester ${sec.semester} · ₹${(rvAck.feePerSubject || 1000).toLocaleString('en-IN')}/subject)`,
        papers: sortAckPapers(sec.papers || []).map((p) => ({
          paperCode: p.paperCode,
          paperName: p.paperName,
        })),
      }))
    : [
        ...paidRegular.map((reg) => ({
          heading: `Subject (Semester ${reg.semester}, Regular)`,
          papers: sortAckPapers(reg.papers || []).map((p) => ({
            paperCode: p.paperCode,
            paperName: p.paperName,
          })),
        })),
        ...paidSupp.map((supp) => ({
          heading: `Subject (Semester ${supp.semester}, Supplementary)`,
          papers: sortAckPapers(supp.papers || []).map((p) => ({
            paperCode: p.paperCode,
            paperName: `${p.paperName}${p.needsVerification ? ' (Verify)' : ''}`,
          })),
        })),
      ];

  const paidSectionsCount = paidSections.length;
  const totalPapersCount = paidSections.reduce((sum, sec) => sum + sec.papers.length, 0);
  const isCompactStack = paidSectionsCount > 1 || totalPapersCount > 8;
  const isExtremeTwoUp = totalPapersCount > 13;

  const logoDataUri = getEmbeddedRgilLogoDataUri();
  const logoHtml = logoDataUri
    ? `<img src="${logoDataUri}" alt="Rajiv Gandhi Institute of Law, Kakinada" class="logo-img">`
    : `<div aria-hidden="true" class="logo-fallback">RGIL</div>`;

  const voidBannerHtml =
    activeAck.status === 'Voided'
      ? `<div class="void-banner"><strong>VOIDED ACKNOWLEDGEMENT</strong> — ${
          activeAck.voidReason ? `${escapeHtml(activeAck.voidReason)} · ` : ''
        }Voided by ${escapeHtml(activeAck.voidedBy || 'staff')} on ${escapeHtml(
          formatAckDateTime(activeAck.voidedAt),
        )}.</div>`
      : '';

  const sectionsHtml = paidSections
    .map((sec) => {
      if (isExtremeTwoUp) {
        const listItems = sec.papers
          .map(
            (p, idx) =>
              `<li class="two-up-item"><span class="two-up-idx">${idx + 1}.</span><span class="two-up-code">${escapeHtml(p.paperCode)}</span><span class="two-up-name">${escapeHtml(p.paperName)}</span></li>`,
          )
          .join('');
        return `<div class="two-up-box"><div class="two-up-hdr">${escapeHtml(sec.heading)}</div><ul class="two-up-list">${listItems}</ul></div>`;
      }

      const bodyRows = sec.papers
        .map(
          (p, idx) =>
            `<tr><td class="col-no">${idx + 1}</td><td class="col-code">${escapeHtml(p.paperCode)}</td><td>${escapeHtml(p.paperName)}</td></tr>`,
        )
        .join('');

      return `<table class="subj-table">
        <thead>
          <tr>
            <th class="col-no">No.</th>
            <th class="col-code">Code</th>
            <th><span>${escapeHtml(sec.heading)}</span></th>
          </tr>
        </thead>
        <tbody>${bodyRows}</tbody>
      </table>`;
    })
    .join('');

  const receiptNosStr =
    activeAck.receiptNos.length > 0 ? activeAck.receiptNos.join(', ') : '—';
  const txIdsStr =
    activeAck.transactionIds.length > 0 ? activeAck.transactionIds.join(', ') : '—';
  const replacesHtml = activeAck.replacesAckNo
    ? `<span>Replaces: ${escapeHtml(activeAck.replacesAckNo)}</span>`
    : '';

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(activeAck.acknowledgementNo)} — RGIL ${escapeHtml(receiptLabel)}</title>
  <style>
    @page { size: A4 portrait; margin: 6mm 8mm; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 16px; background: #fff; color: #000; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; font-variant-numeric: tabular-nums; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .slip { width: 100%; max-width: 194mm; margin: 0 auto; background: #fff; color: #000; border: 1px solid #000; padding: 14px 24px; display: flex; flex-direction: column; gap: 8px; }
    .slip.compact { padding: 12px 20px; gap: 6px; }
    .hdr { border-bottom: 1px solid #000; padding-bottom: 8px; display: flex; align-items: center; gap: 12px; }
    .logo-img { width: 48px; height: 48px; object-fit: contain; border: 1px solid #d4d4d4; padding: 2px; background: #fff; flex-shrink: 0; }
    .logo-fallback { width: 48px; height: 48px; border-radius: 9999px; border: 1px solid #000; display: flex; align-items: center; justify-content: center; font-size: 10px; font-weight: 700; flex-shrink: 0; background: #fff; color: #000; }
    .hdr-text { min-width: 0; }
    .college-name { font-size: 15px; font-weight: 700; text-transform: uppercase; letter-spacing: -0.01em; color: #000; line-height: 1.25; }
    .receipt-title { margin: 2px 0 0; font-size: 13px; font-weight: 700; color: #000; line-height: 1.25; }
    .exam-heading { margin-top: 2px; font-size: 12px; font-weight: 600; line-height: 1.35; color: #000; overflow-wrap: anywhere; }
    .void-banner { padding: 4px 10px; border: 1px solid #991b1b; background: #fff; color: #7f1d1d; font-size: 10.5px; line-height: 1.25; }
    .meta-grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); column-gap: 24px; font-size: 11.5px; line-height: 1.35; }
    .meta-left { grid-column: span 7 / span 7; display: flex; flex-direction: column; gap: 4px; }
    .meta-right { grid-column: span 5 / span 5; display: flex; flex-direction: column; gap: 4px; }
    .meta-row { display: grid; grid-template-columns: 78px minmax(0, 1fr); align-items: baseline; column-gap: 8px; }
    .meta-lbl { color: #525252; font-size: 10.5px; font-weight: 400; }
    .meta-val { font-weight: 700; color: #000; overflow-wrap: anywhere; }
    .meta-val.break-all { word-break: break-all; }
    .subjects-wrap { display: flex; flex-direction: column; gap: 6px; }
    .subj-table { width: 100%; border-collapse: collapse; text-align: left; }
    .subj-table thead tr { border-top: 1px solid #000; border-bottom: 1px solid #000; font-size: 11px; font-weight: 700; color: #000; }
    .subj-table th { padding: 4px 8px 4px 0; font-weight: 700; }
    .subj-table th.col-no { width: 36px; }
    .subj-table th.col-code { width: 112px; }
    .subj-table th:last-child { padding-right: 0; }
    .subj-table tbody { border-bottom: 1px solid #000; }
    .subj-table tbody tr { font-size: 11px; line-height: 1.35; color: #000; }
    .slip.compact .subj-table tbody tr { font-size: 10px; line-height: 1.25; }
    .subj-table tbody tr + tr td { border-top: 1px solid #e5e5e5; }
    .subj-table td { padding: 2px 8px 2px 0; vertical-align: top; }
    .subj-table td.col-no { padding-left: 6px; }
    .subj-table td.col-code { white-space: nowrap; }
    .subj-table td:last-child { padding-right: 0; overflow-wrap: anywhere; }
    .two-up-box { border-top: 1px solid #000; border-bottom: 1px solid #000; }
    .two-up-hdr { padding: 4px 0; border-bottom: 1px solid #a3a3a3; font-size: 10.5px; font-weight: 700; color: #000; }
    .two-up-list { margin: 0; padding: 4px 0; list-style: none; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 16px; row-gap: 2px; font-size: 9.5px; line-height: 1.25; color: #000; }
    .two-up-item { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
    .two-up-idx { color: #525252; flex-shrink: 0; }
    .two-up-code { font-weight: 600; flex-shrink: 0; }
    .two-up-name { overflow-wrap: anywhere; }
    .pay-summary { padding-top: 2px; display: flex; flex-direction: column; gap: 4px; }
    .pay-top { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; }
    .pay-amt { font-size: 14px; font-weight: 700; color: #000; line-height: 1.25; }
    .pay-words { font-size: 11.5px; font-weight: 500; color: #000; }
    .tx-row { display: grid; grid-template-columns: 112px minmax(0, 1fr); align-items: baseline; column-gap: 8px; font-size: 11px; }
    .tx-lbl { color: #525252; }
    .tx-val { font-weight: 700; color: #000; overflow-wrap: anywhere; }
    .ftr { margin-top: 6px; padding-top: 8px; border-top: 1px solid #d4d4d4; display: flex; align-items: center; justify-content: space-between; gap: 16px; font-size: 10.5px; color: #404040; }
    @media print { body { padding: 0; background: #fff; } .no-print { display: none !important; } }
  </style></head><body>
    <article id="ack-print-sheet" class="slip${isCompactStack ? ' compact' : ''}">
      <header class="hdr">
        ${logoHtml}
        <div class="hdr-text">
          <div class="college-name">RAJIV GANDHI INSTITUTE OF LAW, KAKINADA</div>
          <h1 class="receipt-title">${escapeHtml(receiptLabel)}</h1>
          <div class="exam-heading">${escapeHtml(dynamicExamHeading)}</div>
        </div>
      </header>
      ${voidBannerHtml}
      <section aria-label="Student and Receipt Details" class="meta-grid">
        <div class="meta-left">
          <div class="meta-row"><span class="meta-lbl">Name</span><span class="meta-val">${escapeHtml(student.fullName || 'On Record')}</span></div>
          <div class="meta-row"><span class="meta-lbl">Roll No</span><span class="meta-val">${escapeHtml(rollDisplay)}</span></div>
          <div class="meta-row"><span class="meta-lbl">Course</span><span class="meta-val">${escapeHtml(courseWithBatch)}</span></div>
          <div class="meta-row"><span class="meta-lbl">Acad. Year</span><span class="meta-val">${escapeHtml(academicYear)}</span></div>
        </div>
        <div class="meta-right">
          <div class="meta-row"><span class="meta-lbl">Date</span><span class="meta-val">${escapeHtml(issueDateStr)}</span></div>
          <div class="meta-row"><span class="meta-lbl">Receipt No</span><span class="meta-val break-all">${escapeHtml(receiptNosStr)}</span></div>
          <div class="meta-row"><span class="meta-lbl">Ack No</span><span class="meta-val break-all">${escapeHtml(activeAck.acknowledgementNo)}</span></div>
          <div class="meta-row"><span class="meta-lbl">Token No</span><span class="meta-val">${escapeHtml(activeAck.verificationToken || '—')}</span></div>
        </div>
      </section>
      <section aria-label="Paid Examination Subjects" class="subjects-wrap">
        ${sectionsHtml}
      </section>
      <section aria-label="Payment Summary" class="pay-summary">
        <div class="pay-top">
          <div class="pay-amt">Amount Paid: ${escapeHtml(formatCounterAckInr(activeAck.totalFeePaid))}</div>
          <div class="pay-words">${escapeHtml(amountWords)}</div>
        </div>
        <div class="tx-row">
          <span class="tx-lbl">Transaction Ref</span>
          <span class="tx-val">${escapeHtml(txIdsStr)}</span>
        </div>
      </section>
      <footer class="ftr">
        <span>Issued By: ${escapeHtml(activeAck.issuedBy)} · ${escapeHtml(formatAckDateTime(activeAck.issuedAt))}</span>
        ${replacesHtml}
      </footer>
    </article>
  </body></html>`;

  return { statusCode: 200, html };
}

export function cleanupBbaFromNotifications(): number {
  const rows = db
    .prepare(
      `SELECT id, title, semesters_by_programme_json, extra_supplementary_json,
              optional_papers_by_target_json, last_chance_rules_json
       FROM exam_notifications`,
    )
    .all() as unknown as Array<Record<string, unknown>>;
  if (rows.length === 0) return 0;

  let updatedCount = 0;
  const upd = db.prepare(
    `UPDATE exam_notifications
     SET title = ?,
         semesters_by_programme_json = ?,
         extra_supplementary_json = ?,
         optional_papers_by_target_json = ?,
         last_chance_rules_json = ?
     WHERE id = ?`,
  );
  runInTransaction(() => {
    for (const row of rows) {
      const oldTitle = String(row.title || '');
      const cleanTitle = stripBbaFromText(oldTitle) || oldTitle;

      const semsRaw = safeJsonParse<Record<string, unknown>>(row.semesters_by_programme_json, {});
      const cleanSems = {
        LLB: sanitizeSemesterArray(semsRaw.LLB, 6),
        BALLB: sanitizeSemesterArray(semsRaw.BALLB, 10),
        BBALLB: [],
      };
      const cleanSemsJson = JSON.stringify(cleanSems);

      const extraRaw = safeJsonParse<Record<string, unknown>>(row.extra_supplementary_json, {});
      const cleanExtra = {
        LLB: sanitizeSemesterArray(extraRaw.LLB, 6),
        BALLB: sanitizeSemesterArray(extraRaw.BALLB, 10),
        BBALLB: [],
      };
      const cleanExtraJson = JSON.stringify(cleanExtra);

      const optRaw = safeJsonParse<Record<string, unknown>>(row.optional_papers_by_target_json, {});
      const cleanOpt = sanitizeOptionalPapersMap(optRaw);
      const cleanOptJson = JSON.stringify(cleanOpt);

      const lcRaw = safeJsonParse<unknown[]>(row.last_chance_rules_json, []);
      const cleanLc = sanitizeLastChanceRules(lcRaw);
      const cleanLcJson = JSON.stringify(cleanLc);

      if (
        cleanTitle !== oldTitle ||
        cleanSemsJson !== String(row.semesters_by_programme_json || '') ||
        cleanExtraJson !== String(row.extra_supplementary_json || '') ||
        cleanOptJson !== String(row.optional_papers_by_target_json || '') ||
        cleanLcJson !== String(row.last_chance_rules_json || '')
      ) {
        upd.run(cleanTitle, cleanSemsJson, cleanExtraJson, cleanOptJson, cleanLcJson, String(row.id));
        updatedCount += 1;
      }
    }
  });
  return updatedCount;
}

export function registerExamNotificationRoutes({
  app,
  requireAuth,
  requirePermission,
  extractClientIp,
  verifyExamFeeApiKey,
}: RegisterExamNotificationRoutesOptions): void {
  registerPublicVerifyRoutes(app);
  try {
    cleanupBbaFromNotifications();
  } catch (err) {
    console.error('[ExamNotifications] BBA title cleanup error:', err);
  }
  try {
    runOneTimePaymentCleanupMigration();
  } catch (err) {
    console.error('[ExamNotifications] Startup payment cleanup migration error:', err);
  }
  try {
    refreshExamFeeClassifications();
  } catch (err) {
    console.error('[ExamNotifications] Startup fee classification refresh error:', err);
  }

  const requireAddOrEdit = (req: Request, res: Response, next: NextFunction): void => {
    const actor = (req as NotificationAuthRequest).authUser;
    if (!actor) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    if (
      actor.role === 'super_admin' ||
      actor.permissions.canAdd ||
      actor.permissions.canEdit ||
      actor.permissions.canBulkUpload
    ) {
      next();
      return;
    }
    res.status(403).json({
      ok: false,
      error: 'Access denied: Add or Edit permission is required.',
    });
  };

  // --- Batch Semester Map ---

  app.get('/api/batch-semesters', requireAuth, requirePermission('canView'), (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    const batchSemesters = ensureBatchSemesterProgressSeeded(actor.username);
    res.json({ ok: true, batchSemesters });
  });

  app.put('/api/batch-semesters/:id', requireAuth, requirePermission('canEdit'), (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    const id = safeTruncate(req.params.id, 100);
    ensureBatchSemesterProgressSeeded(actor.username);

    const existing = db
      .prepare('SELECT * FROM batch_semester_progress WHERE id = ?')
      .get(id) as unknown as Record<string, unknown> | undefined;
    if (!existing) {
      res.status(404).json({ ok: false, error: 'Batch semester entry not found.' });
      return;
    }

    const courseKey = String(existing.course_key) === 'LLB' ? 'LLB' : 'BALLB';
    const maxSem = courseKey === 'BALLB' ? 10 : 6;
    const body = (req.body || {}) as Record<string, unknown>;
    const currentSemester = Number(body.currentSemester);

    if (!Number.isInteger(currentSemester) || currentSemester < 0 || currentSemester > maxSem) {
      res.status(400).json({
        ok: false,
        error: `Current semester must be 0 (Completed) or between 1 and ${maxSem}.`,
      });
      return;
    }

    const additionalSemesters = sanitizeSemesterArray(body.additionalSemesters, maxSem).filter(
      (s) => s !== currentSemester,
    );
    const confirmed = body.confirmed === false ? 0 : 1;
    const reason =
      safeTruncate(body.reason, 250) ||
      (Number(existing.confirmed) === 1
        ? 'Batch semester updated by staff'
        : 'Batch semester confirmed by staff');

    const prevSem = Number(existing.current_semester) || 0;
    const prevAdd = sanitizeSemesterArray(
      safeJsonParse<number[]>(existing.additional_semesters_json, []),
      maxSem,
    );
    const history = safeJsonParse<BatchSemesterHistoryEntry[]>(existing.history_json, []);
    const nowIso = new Date().toISOString();
    history.unshift({
      previousSemester: prevSem,
      nextSemester: currentSemester,
      previousAdditional: prevAdd,
      nextAdditional: additionalSemesters,
      action: Number(existing.confirmed) === 1 ? 'edit' : 'confirm',
      reason,
      updatedBy: actor.username,
      updatedAt: nowIso,
    });

    db.prepare(
      `UPDATE batch_semester_progress SET
        current_semester = ?,
        additional_semesters_json = ?,
        confirmed = ?,
        history_json = ?,
        updated_by = ?,
        updated_at = ?
      WHERE id = ?`,
    ).run(
      currentSemester,
      JSON.stringify(additionalSemesters),
      confirmed,
      JSON.stringify(history.slice(0, 40)),
      actor.username,
      nowIso,
      id,
    );

    const updated = db
      .prepare('SELECT * FROM batch_semester_progress WHERE id = ?')
      .get(id) as unknown as Record<string, unknown>;
    const batchSemesters = ensureBatchSemesterProgressSeeded(actor.username);
    const hydrated = batchSemesters.find((b) => b.id === id) || serializeBatchProgressRow(updated);

    writeAuditLog({
      actorId: actor.id,
      actorUsername: actor.username,
      actorRole: actor.role,
      action: 'BATCH_SEMESTER_UPDATED',
      target: `${existing.course_key}:${existing.batch}`,
      details: `Batch ${existing.batch} (${existing.programme}) -> Sem ${currentSemester}${
        additionalSemesters.length > 0 ? ` (+ ${additionalSemesters.join(', ')})` : ''
      }`,
      before: serializeBatchProgressRow(existing),
      after: hydrated,
      reason,
      ipAddress: extractClientIp(req),
    });

    res.json({ ok: true, batchSemester: hydrated, batchSemesters });
  });

  app.post('/api/batch-semesters/confirm-all', requireAuth, requirePermission('canEdit'), (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    const reason =
      safeTruncate((req.body || {}).reason, 250) || 'Confirmed all initial batch semester assignments';
    ensureBatchSemesterProgressSeeded(actor.username);

    const unconfirmed = db
      .prepare('SELECT * FROM batch_semester_progress WHERE confirmed = 0')
      .all() as unknown as Array<Record<string, unknown>>;

    const nowIso = new Date().toISOString();
    runInTransaction(() => {
      const upd = db.prepare(
        `UPDATE batch_semester_progress SET confirmed = 1, history_json = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
      );
      for (const row of unconfirmed) {
        const curSem = Number(row.current_semester) || 0;
        const history = safeJsonParse<BatchSemesterHistoryEntry[]>(row.history_json, []);
        history.unshift({
          previousSemester: curSem,
          nextSemester: curSem,
          action: 'confirm',
          reason,
          updatedBy: actor.username,
          updatedAt: nowIso,
        });
        upd.run(JSON.stringify(history.slice(0, 40)), actor.username, nowIso, String(row.id));
      }
    });

    if (unconfirmed.length > 0) {
      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'BATCH_SEMESTERS_CONFIRMED_ALL',
        target: `${unconfirmed.length} batch(es)`,
        details: `Confirmed ${unconfirmed.length} seeded batch semester entries`,
        reason,
        ipAddress: extractClientIp(req),
      });
    }

    const batchSemesters = ensureBatchSemesterProgressSeeded(actor.username);
    res.json({ ok: true, confirmedCount: unconfirmed.length, batchSemesters });
  });

  // --- Paper Catalog ---

  app.get('/api/paper-catalog', requireAuth, requirePermission('canView'), (_req: Request, res: Response) => {
    res.json({ ok: true, catalog: getAllPaperCatalog() });
  });

  app.patch('/api/paper-catalog/:id', requireAuth, requirePermission('canEdit'), (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    const id = safeTruncate(req.params.id, 100);
    const existing = db
      .prepare('SELECT * FROM paper_catalog WHERE id = ?')
      .get(id) as unknown as Record<string, unknown> | undefined;
    if (!existing) {
      res.status(404).json({ ok: false, error: 'Catalog paper not found.' });
      return;
    }

    const body = (req.body || {}) as {
      paperName?: unknown;
      reason?: unknown;
    };

    const nextPaperName =
      typeof body.paperName === 'string' && body.paperName.trim()
        ? safeTruncate(body.paperName, 220)
        : String(existing.paper_name);
    const reason = safeTruncate(body.reason, 250) || 'Catalog paper updated by admin';
    const nowIso = new Date().toISOString();

    db.prepare(
      `UPDATE paper_catalog
       SET counts_for_fee = 1, paper_name = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextPaperName, nowIso, id);

    const updated = db
      .prepare('SELECT * FROM paper_catalog WHERE id = ?')
      .get(id) as unknown as Record<string, unknown>;

    writeAuditLog({
      actorId: actor.id,
      actorUsername: actor.username,
      actorRole: actor.role,
      action: 'PAPER_CATALOG_UPDATED',
      target: String(existing.paper_code),
      details: `Updated ${existing.paper_code}: paperName="${nextPaperName}"`,
      before: serializePaperCatalogRow(existing),
      after: serializePaperCatalogRow(updated),
      reason,
      ipAddress: extractClientIp(req),
    });

    res.json({ ok: true, paper: serializePaperCatalogRow(updated) });
  });

  // --- Exam Notifications ---

  const largeNotifJson = express.json({ limit: '20mb' });

  app.get('/api/exam-notifications', requireAuth, requirePermission('canView'), (req: Request, res: Response) => {
    const rawFilter = String(req.query.filter || '').toLowerCase();
    const filter: 'active' | 'deleted' | 'all' =
      rawFilter === 'deleted' || req.query.onlyDeleted === '1'
        ? 'deleted'
        : req.query.includeDeleted === '1'
          ? 'all'
          : 'active';
    res.json({ ok: true, notifications: getAllExamNotifications(filter) });
  });

  app.get('/api/exam-notifications/cleanup-report', requireAuth, requirePermission('canView'), (_req: Request, res: Response) => {
    const report = getLatestPaymentCleanupReport();
    res.json({ ok: true, report });
  });

  app.post('/api/exam-notifications/cleanup-report/dismiss', requireAuth, requirePermission('canView'), (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    const report = dismissPaymentCleanupBanner({
      actor,
      ipAddress: extractClientIp(req),
    });
    res.json({ ok: true, report });
  });

  app.get('/api/exam-notifications/cleanup-report/export.csv', requireAuth, requirePermission('canView'), (_req: Request, res: Response) => {
    const report = getLatestPaymentCleanupReport();
    if (!report) {
      res.status(404).json({ ok: false, error: 'No cleanup report available.' });
      return;
    }
    const csv = buildCleanupReportCsv(report);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="payment-cleanup-report-${report.runId}.csv"`);
    res.send(csv);
  });

  app.get('/api/exam-notifications/reconcile-preview-all', requireAuth, requirePermission('canView'), (_req: Request, res: Response) => {
    try {
      const preview = computeReconcilePreviewAllOpen();
      res.json({ ok: true, preview });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to preview reconciliation across open notifications.',
      });
    }
  });

  app.post('/api/exam-notifications/reconcile-apply-all', requireAuth, requireAddOrEdit, (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    const body = (req.body || {}) as Record<string, unknown>;
    try {
      const out = applyReconcileAllOpenWithBatch({
        actor,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true, ...out });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to reconcile open notifications.',
      });
    }
  });

  app.get('/api/exam-notifications/:id/candidates/:studentId/why', requireAuth, requirePermission('canView'), (req: Request, res: Response) => {
    const notificationId = safeTruncate(req.params.id, 100);
    const studentId = safeTruncate(req.params.studentId, 100);
    const explanation = buildCandidatePaymentExplanation(notificationId, studentId);
    if (!explanation) {
      res.status(404).json({ ok: false, error: 'Candidate or notification not found.' });
      return;
    }
    res.json({ ok: true, explanation });
  });

  app.post(
    '/api/exam-notifications/parse-pdf',
    largeNotifJson,
    requireAuth,
    requireAddOrEdit,
    async (req: Request, res: Response) => {
      const body = (req.body || {}) as {
        fileName?: unknown;
        mimeType?: unknown;
        dataBase64?: unknown;
        useLlm?: unknown;
      };
      const rawBase64 = String(body.dataBase64 || '')
        .replace(/^data:[^;]+;base64,/, '')
        .trim();
      if (!rawBase64) {
        res.status(400).json({ ok: false, error: 'Notification PDF or image payload is required.' });
        return;
      }

      const buf = Buffer.from(rawBase64, 'base64');
      if (buf.length === 0 || buf.length > 12 * 1024 * 1024) {
        res.status(400).json({
          ok: false,
          error: 'Notification file must be non-empty and under 12 MB.',
        });
        return;
      }

      try {
        const fileName = safeTruncate(body.fileName || 'notification.pdf', 180) || 'notification.pdf';
        const mimeType = safeTruncate(body.mimeType || 'application/pdf', 100) || 'application/pdf';
        const parsed = await parseNotificationPdfBuffer(buf, fileName, mimeType, {
          useLlm: body.useLlm !== false,
        });

        // Check duplicate SHA-256 against active source_documents & notifications
        const dupNotif = db
          .prepare(
            `SELECT id, title, created_at
             FROM exam_notifications
             WHERE source_file_sha256 = ? AND deleted_at IS NULL
             LIMIT 1`,
          )
          .get(parsed.sha256) as unknown as { id: string; title: string; created_at: string } | undefined;

        const dupDoc = !dupNotif
          ? (db
              .prepare(
                `SELECT id, linked_entity_id, file_name, created_at
                 FROM source_documents
                 WHERE sha256 = ? AND deleted_at IS NULL
                 LIMIT 1`,
              )
              .get(parsed.sha256) as unknown as
              | { id: string; linked_entity_id: string; file_name: string; created_at: string }
              | undefined)
          : undefined;

        if (dupNotif) {
          parsed.duplicateWarning = {
            exists: true,
            notificationId: dupNotif.id,
            notificationTitle: dupNotif.title,
            uploadedAt: dupNotif.created_at,
          };
        } else if (dupDoc) {
          parsed.duplicateWarning = {
            exists: true,
            sourceDocumentId: dupDoc.id,
            notificationId: dupDoc.linked_entity_id || undefined,
            notificationTitle: dupDoc.file_name,
            uploadedAt: dupDoc.created_at,
          };
        }

        res.json({ ok: true, parsed });
      } catch (err) {
        res.status(400).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Unable to parse notification file.',
        });
      }
    },
  );

  app.post('/api/exam-notifications/preview', requireAuth, requireAddOrEdit, (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    const body = (req.body || {}) as Record<string, unknown>;
    const semsRaw = (body.semestersByProgramme || {}) as Record<string, unknown>;
    const extraRaw = (body.extraSupplementaryByProgramme || {}) as Record<string, unknown>;
    const sessionLabel = safeTruncate(body.sessionLabel, 100);
    const examStartDate = isIsoDateOrEmpty(body.examStartDate).value;

    const semestersByProgramme = {
      LLB: sanitizeSemesterArray(semsRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(semsRaw.BALLB, 10),
      BBALLB: [],
    };
    const extraSupplementaryByProgramme = {
      LLB: sanitizeSemesterArray(extraRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(extraRaw.BALLB, 10),
      BBALLB: [],
    };
    const lastChanceRules = sanitizeLastChanceRules(body.lastChanceRules);

    const referenceDate = parseNotificationReferenceDate(examStartDate, sessionLabel);
    recomputeBatchSemesterProgress(actor.username, referenceDate);
    const inputs = loadCandidateInputs('');
    const preview: ExamNotificationPreviewResponse = buildNotificationPreview({
      semestersByProgramme,
      extraSupplementaryByProgramme,
      lastChanceRules,
      sessionLabel,
      examStartDate,
      students: inputs.students,
      results: inputs.results,
      readmissionHistory: inputs.readmissionHistory,
      catalog: inputs.catalog,
      batchProgress: inputs.batchProgress,
      optionalChoices: inputs.optionalChoices,
      semesterOverrides: inputs.semesterOverrides,
      arrearAdjustments: inputs.arrearAdjustments,
    });

    res.json({ ok: true, preview, batchSemesters: inputs.batchProgress });
  });

  app.post('/api/exam-notifications', largeNotifJson, requireAuth, requireAddOrEdit, (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    const body = (req.body || {}) as Record<string, unknown>;

    const reference = safeTruncate(body.reference, 80);
    const title = stripBbaFromText(safeTruncate(body.title, 200)) || safeTruncate(body.title, 200);
    const sessionLabel = safeTruncate(body.sessionLabel, 60);

    if (!title) {
      res.status(400).json({ ok: false, error: 'Notification title is required.' });
      return;
    }

    const semsRaw = (body.semestersByProgramme || {}) as Record<string, unknown>;
    const extraRaw = (body.extraSupplementaryByProgramme || {}) as Record<string, unknown>;
    const semsByProg = {
      LLB: sanitizeSemesterArray(semsRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(semsRaw.BALLB, 10),
      BBALLB: [],
    };
    const extraSuppByProg = {
      LLB: sanitizeSemesterArray(extraRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(extraRaw.BALLB, 10),
      BBALLB: [],
    };

    if (
      semsByProg.LLB.length === 0 &&
      semsByProg.BALLB.length === 0 &&
      extraSuppByProg.LLB.length === 0 &&
      extraSuppByProg.BALLB.length === 0
    ) {
      res.status(400).json({
        ok: false,
        error: 'Select at least one semester for LL.B. or B.A. LL.B..',
      });
      return;
    }

    const applyFrom = isIsoDateOrEmpty(body.applyFrom);
    const startDate = isIsoDateOrEmpty(body.startDate);
    const lastDateNoFine = isIsoDateOrEmpty(body.lastDateNoFine);
    const lastDateWithFine = isIsoDateOrEmpty(body.lastDateWithFine);
    const examStartDate = isIsoDateOrEmpty(body.examStartDate);
    if (!applyFrom.ok || !startDate.ok || !lastDateNoFine.ok || !lastDateWithFine.ok || !examStartDate.ok) {
      res.status(400).json({ ok: false, error: 'Dates must be valid YYYY-MM-DD values.' });
      return;
    }

    let feeParsed: ReturnType<typeof parseFeeScheduleBody>;
    try {
      feeParsed = parseFeeScheduleBody((body.feeSchedule || {}) as Record<string, unknown>);
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid fee schedule values.',
      });
      return;
    }

    const universityFeeSchedule = sanitizeUniversityFeeSchedule(body.universityFeeSchedule);
    const lastChanceRules = sanitizeLastChanceRules(body.lastChanceRules);

    const maxArrearYears = Math.max(0, Math.min(20, Math.trunc(Number(body.maxArrearYears) || 0)));
    const maxArrearAttempts = Math.max(0, Math.min(20, Math.trunc(Number(body.maxArrearAttempts) || 0)));
    const requestedStatus = String(body.status || 'draft');
    const status: ExamNotificationStatus =
      requestedStatus === 'open' || requestedStatus === 'closed' ? requestedStatus : 'draft';

    const optionalPapersByTarget = sanitizeOptionalPapersMap(body.optionalPapersByTarget);
    const catalog = getAllPaperCatalog();
    const catCheck = validateOptionalPapersAgainstCatalog(optionalPapersByTarget, catalog);
    if (!catCheck.ok) {
      res.status(400).json({ ok: false, error: catCheck.error });
      return;
    }

    if (status === 'open' || body.confirmOptionalPapers === true) {
      const missingOptTargets = findMissingNotificationOptionalTargets(
        semsByProg,
        optionalPapersByTarget,
        catalog,
      );
      if (missingOptTargets.length > 0) {
        res.status(400).json({
          ok: false,
          error: `Set required optional paper(s) for ${missingOptTargets
            .map((m) => `${m.programmeLabel} Sem ${m.semester}`)
            .join(', ')} before confirming or opening this notification.`,
        });
        return;
      }
    }

    let attached: ReturnType<typeof saveNotificationAttachment> | null = null;
    const sourceFile = body.sourceFile as
      | { fileName?: unknown; mimeType?: unknown; dataBase64?: unknown }
      | undefined
      | null;
    if (sourceFile && typeof sourceFile.dataBase64 === 'string' && sourceFile.dataBase64.trim()) {
      try {
        attached = saveNotificationAttachment(sourceFile);
      } catch (err) {
        res.status(400).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid notification attachment.',
        });
        return;
      }
    }

    const id = `notif_${crypto.randomUUID()}`;
    const schedId = `sched_${crypto.randomUUID()}`;
    const sourceDocId = attached ? `sdoc_${crypto.randomUUID()}` : '';
    const nowIso = new Date().toISOString();
    const extractedTextHint = safeTruncate(body.extractedText, 12000);

    try {
      runInTransaction(() => {
        db.prepare(
          `INSERT INTO exam_notifications (
            id, reference_no, title, session_label, academic_year, term, exam_session,
            semesters_by_programme_json, extra_supplementary_json, optional_papers_by_target_json,
            arrear_semesters_by_programme_json, include_all_arrear_semesters,
            max_arrear_years, max_arrear_attempts,
            apply_from, start_date, last_date_no_fine, last_date_with_fine, exam_start_date,
            status, batches_advanced_at, file_path, source_file_name, source_mime_type, source_file_size,
            university_fee_schedule_json, last_chance_rules_json, source_file_sha256, source_document_id,
            created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, '', '', ?, ?, ?, ?, '{}', 0, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          reference,
          title,
          sessionLabel,
          sessionLabel,
          JSON.stringify(semsByProg),
          JSON.stringify(extraSuppByProg),
          JSON.stringify(optionalPapersByTarget),
          maxArrearYears,
          maxArrearAttempts,
          applyFrom.value,
          startDate.value,
          lastDateNoFine.value,
          lastDateWithFine.value,
          examStartDate.value,
          status,
          attached?.filePath || '',
          attached?.fileName || '',
          attached?.mimeType || '',
          attached?.fileSize || 0,
          JSON.stringify(universityFeeSchedule || {}),
          JSON.stringify(lastChanceRules),
          attached?.sha256 || '',
          sourceDocId,
          actor.username,
          nowIso,
          nowIso,
        );

        db.prepare(
          `INSERT INTO exam_fee_schedules (
            id, notification_id,
            regular_fee_per_semester, supplementary_tier1_fee, supplementary_tier2_fee,
            supplementary_tier3_plus_fee, supplementary_seminar_flat_fee,
            improvement_fee, other_fees_json, late_fee_tiers_json,
            updated_by, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          schedId,
          id,
          feeParsed.regularFeePerSemester,
          feeParsed.supplementaryTier1Fee,
          feeParsed.supplementaryTier2Fee,
          feeParsed.supplementaryTier3PlusFee,
          feeParsed.supplementarySeminarFlatFee,
          feeParsed.improvementFee,
          JSON.stringify(feeParsed.otherFees),
          JSON.stringify(feeParsed.lateFeeTiers),
          actor.username,
          nowIso,
        );

        if (attached && sourceDocId) {
          db.prepare(
            `INSERT INTO source_documents (
              id, doc_type, linked_entity_id, file_name, mime_type, file_size,
              sha256, file_path, extracted_text, parsed_json, uploaded_by, created_at
            ) VALUES (?, 'exam_notification', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            sourceDocId,
            id,
            attached.fileName,
            attached.mimeType,
            attached.fileSize,
            attached.sha256,
            attached.filePath,
            extractedTextHint,
            JSON.stringify({ reference, title, sessionLabel, semestersByProgramme: semsByProg }),
            actor.username,
            nowIso,
          );
        }

        // Auto-confirm detected batch semester history entries when creating a notification
        if (body.confirmAutoDetectedSemesters === true) {
          const allUnconfirmed = db
            .prepare('SELECT * FROM batch_semester_progress WHERE confirmed = 0')
            .all() as unknown as Array<Record<string, unknown>>;
          const updBsp = db.prepare(
            `UPDATE batch_semester_progress SET confirmed = 1, history_json = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
          );
          for (const row of allUnconfirmed) {
            const curSem = Number(row.current_semester) || 0;
            const history = safeJsonParse<BatchSemesterHistoryEntry[]>(row.history_json, []);
            history.unshift({
              previousSemester: curSem,
              nextSemester: curSem,
              action: 'confirm',
              notificationId: id,
              reason: `Confirmed on creation of notification "${title}"`,
              updatedBy: actor.username,
              updatedAt: nowIso,
            });
            updBsp.run(JSON.stringify(history.slice(0, 40)), actor.username, nowIso, String(row.id));
          }
        }

        syncRegistrationsAndMatchPayments(id, actor.username);
      });
    } catch (err) {
      if (attached?.filePath) removeNotificationFileIfPresent(attached.filePath);
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to create exam notification.',
      });
      return;
    }

    const created = getExamNotificationById(id)!;
    writeAuditLog({
      actorId: actor.id,
      actorUsername: actor.username,
      actorRole: actor.role,
      action: 'EXAM_NOTIFICATION_CREATED',
      target: id,
      details: `Created notification "${title}"${sessionLabel ? ` (${sessionLabel})` : ''}`,
      after: created,
      ipAddress: extractClientIp(req),
    });

    res.status(201).json({ ok: true, notification: created });
  });

  app.put('/api/exam-notifications/:id', largeNotifJson, requireAuth, requirePermission('canEdit'), (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    const id = safeTruncate(req.params.id, 100);
    const existingRow = db
      .prepare('SELECT * FROM exam_notifications WHERE id = ? AND deleted_at IS NULL')
      .get(id) as unknown as Record<string, unknown> | undefined;
    if (!existingRow) {
      res.status(404).json({ ok: false, error: 'Exam notification not found.' });
      return;
    }
    const before = getExamNotificationById(id);
    const body = (req.body || {}) as Record<string, unknown>;

    const reference = safeTruncate(body.reference ?? existingRow.reference_no, 80);
    const rawPutTitle = safeTruncate(body.title ?? existingRow.title, 200);
    const title = stripBbaFromText(rawPutTitle) || rawPutTitle;
    const sessionLabel = safeTruncate(
      body.sessionLabel ?? existingRow.session_label ?? existingRow.exam_session,
      60,
    );

    if (!title) {
      res.status(400).json({ ok: false, error: 'Notification title is required.' });
      return;
    }

    const semsRaw = (body.semestersByProgramme ||
      safeJsonParse(existingRow.semesters_by_programme_json, {})) as Record<string, unknown>;
    const extraRaw = (body.extraSupplementaryByProgramme ||
      safeJsonParse(existingRow.extra_supplementary_json, {})) as Record<string, unknown>;

    const semsByProg = {
      LLB: sanitizeSemesterArray(semsRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(semsRaw.BALLB, 10),
      BBALLB: [],
    };
    const extraSuppByProg = {
      LLB: sanitizeSemesterArray(extraRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(extraRaw.BALLB, 10),
      BBALLB: [],
    };
    if (
      semsByProg.LLB.length === 0 &&
      semsByProg.BALLB.length === 0 &&
      extraSuppByProg.LLB.length === 0 &&
      extraSuppByProg.BALLB.length === 0
    ) {
      res.status(400).json({ ok: false, error: 'Select at least one semester.' });
      return;
    }

    const applyFrom = isIsoDateOrEmpty(body.applyFrom ?? existingRow.apply_from);
    const startDate = isIsoDateOrEmpty(body.startDate ?? existingRow.start_date);
    const lastDateNoFine = isIsoDateOrEmpty(body.lastDateNoFine ?? existingRow.last_date_no_fine);
    const lastDateWithFine = isIsoDateOrEmpty(body.lastDateWithFine ?? existingRow.last_date_with_fine);
    const examStartDate = isIsoDateOrEmpty(body.examStartDate ?? existingRow.exam_start_date);
    if (!applyFrom.ok || !startDate.ok || !lastDateNoFine.ok || !lastDateWithFine.ok || !examStartDate.ok) {
      res.status(400).json({ ok: false, error: 'Dates must be valid YYYY-MM-DD values.' });
      return;
    }

    const maxArrearYears =
      body.maxArrearYears !== undefined
        ? Math.max(0, Math.min(20, Math.trunc(Number(body.maxArrearYears) || 0)))
        : Math.max(0, Number(existingRow.max_arrear_years) || 0);
    const maxArrearAttempts =
      body.maxArrearAttempts !== undefined
        ? Math.max(0, Math.min(20, Math.trunc(Number(body.maxArrearAttempts) || 0)))
        : Math.max(0, Number(existingRow.max_arrear_attempts) || 0);

    const nextUnivFee =
      body.universityFeeSchedule !== undefined
        ? sanitizeUniversityFeeSchedule(body.universityFeeSchedule)
        : sanitizeUniversityFeeSchedule(
            safeJsonParse(existingRow.university_fee_schedule_json, {}),
          );
    const nextLastChance =
      body.lastChanceRules !== undefined
        ? sanitizeLastChanceRules(body.lastChanceRules)
        : sanitizeLastChanceRules(safeJsonParse(existingRow.last_chance_rules_json, []));

    const nextOptionalPapers =
      body.optionalPapersByTarget !== undefined
        ? sanitizeOptionalPapersMap(body.optionalPapersByTarget)
        : before?.optionalPapersByTarget || {};
    const catalog = getAllPaperCatalog();
    const optCheck = validateOptionalPapersAgainstCatalog(nextOptionalPapers, catalog);
    if (!optCheck.ok) {
      res.status(400).json({ ok: false, error: optCheck.error });
      return;
    }
    if (String(existingRow.status) === 'open' || body.confirmOptionalPapers === true) {
      const missingOptTargets = findMissingNotificationOptionalTargets(
        semsByProg,
        nextOptionalPapers,
        catalog,
      );
      if (missingOptTargets.length > 0) {
        res.status(400).json({
          ok: false,
          error: `Set required optional paper(s) for ${missingOptTargets
            .map((m) => `${m.programmeLabel} Sem ${m.semester}`)
            .join(', ')} before confirming or opening this notification.`,
        });
        return;
      }
    }

    const prevOptMap = before?.optionalPapersByTarget || {};
    const changedTargets: Array<{ progKey: NotificationProgrammeKey; semester: number }> = [];
    for (const k of new Set([...Object.keys(prevOptMap), ...Object.keys(nextOptionalPapers)])) {
      if ((prevOptMap[k] || '').toUpperCase() !== (nextOptionalPapers[k] || '').toUpperCase()) {
        const m = /^(LLB|BALLB|BBALLB):(\d{1,2})$/.exec(k);
        if (m) changedTargets.push({ progKey: m[1] as NotificationProgrammeKey, semester: Number(m[2]) });
      }
    }
    const affectedAcks = findActiveAcknowledgementsAffectedByOptionalChange(id, changedTargets);
    const voidReason = safeTruncate(body.reason, 250);
    if (affectedAcks.length > 0 && (body.confirmVoidAcknowledgements !== true || !voidReason)) {
      res.status(409).json({
        ok: false,
        requiresVoidAndReissue: true,
        affectedCount: affectedAcks.length,
        affectedStudents: affectedAcks.map((a) => ({
          studentId: a.studentId,
          rollNo: a.rollNo,
          acknowledgementNo: a.acknowledgementNo,
        })),
        error: `${affectedAcks.length} issued acknowledgement(s) are affected by changing optional paper(s). Confirm Void & Reissue with a reason.`,
      });
      return;
    }

    let nextFilePath = String(existingRow.file_path || '');
    let nextFileName = String(existingRow.source_file_name || '');
    let nextMimeType = String(existingRow.source_mime_type || '');
    let nextFileSize = Number(existingRow.source_file_size) || 0;
    let nextSha256 = String(existingRow.source_file_sha256 || '');
    let nextSourceDocId = String(existingRow.source_document_id || '');
    let oldFileToDelete = '';

    const sourceFile = body.sourceFile as
      | { fileName?: unknown; mimeType?: unknown; dataBase64?: unknown }
      | undefined
      | null;
    if (sourceFile && typeof sourceFile.dataBase64 === 'string' && sourceFile.dataBase64.trim()) {
      try {
        const saved = saveNotificationAttachment(sourceFile);
        oldFileToDelete = nextFilePath;
        nextFilePath = saved.filePath;
        nextFileName = saved.fileName;
        nextMimeType = saved.mimeType;
        nextFileSize = saved.fileSize;
        nextSha256 = saved.sha256;
        nextSourceDocId = `sdoc_${crypto.randomUUID()}`;
      } catch (err) {
        res.status(400).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid notification attachment.',
        });
        return;
      }
    } else if (body.clearAttachment === true) {
      oldFileToDelete = nextFilePath;
      nextFilePath = '';
      nextFileName = '';
      nextMimeType = '';
      nextFileSize = 0;
      nextSha256 = '';
      nextSourceDocId = '';
    }

    const nowIso = new Date().toISOString();
    runInTransaction(() => {
      db.prepare(
        `UPDATE exam_notifications SET
          reference_no = ?, title = ?, session_label = ?, exam_session = ?,
          semesters_by_programme_json = ?, extra_supplementary_json = ?,
          optional_papers_by_target_json = ?,
          max_arrear_years = ?, max_arrear_attempts = ?,
          apply_from = ?, start_date = ?, last_date_no_fine = ?, last_date_with_fine = ?, exam_start_date = ?,
          file_path = ?, source_file_name = ?, source_mime_type = ?, source_file_size = ?,
          university_fee_schedule_json = ?, last_chance_rules_json = ?,
          source_file_sha256 = ?, source_document_id = ?,
          updated_at = ?
        WHERE id = ?`,
      ).run(
        reference,
        title,
        sessionLabel,
        sessionLabel,
        JSON.stringify(semsByProg),
        JSON.stringify(extraSuppByProg),
        JSON.stringify(nextOptionalPapers),
        maxArrearYears,
        maxArrearAttempts,
        applyFrom.value,
        startDate.value,
        lastDateNoFine.value,
        lastDateWithFine.value,
        examStartDate.value,
        nextFilePath,
        nextFileName,
        nextMimeType,
        nextFileSize,
        JSON.stringify(nextUnivFee || {}),
        JSON.stringify(nextLastChance),
        nextSha256,
        nextSourceDocId,
        nowIso,
        id,
      );

      if (sourceFile && nextSourceDocId && nextSha256) {
        db.prepare(
          `INSERT INTO source_documents (
            id, doc_type, linked_entity_id, file_name, mime_type, file_size,
            sha256, file_path, extracted_text, parsed_json, uploaded_by, created_at
          ) VALUES (?, 'exam_notification', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          nextSourceDocId,
          id,
          nextFileName,
          nextMimeType,
          nextFileSize,
          nextSha256,
          nextFilePath,
          safeTruncate(body.extractedText, 12000),
          JSON.stringify({ reference, title, sessionLabel, semestersByProgramme: semsByProg }),
          actor.username,
          nowIso,
        );
      }

      const afterBasic = getExamNotificationById(id)!;
      syncStudentOptionalChoicesFromNotificationAndResults(afterBasic, actor.username);
      for (const ack of affectedAcks) {
        voidNotificationAcknowledgement({
          notificationId: id,
          ackId: ack.id,
          reason: voidReason,
          reissue: body.reissueAfterVoid !== false,
          actor,
          ipAddress: extractClientIp(req),
        });
      }
      syncRegistrationsAndMatchPayments(id, actor.username, { pruneOutOfWindow: true });
    });

    if (oldFileToDelete && oldFileToDelete !== nextFilePath) {
      removeNotificationFileIfPresent(oldFileToDelete);
    }

    const updated = getExamNotificationById(id)!;
    writeAuditLog({
      actorId: actor.id,
      actorUsername: actor.username,
      actorRole: actor.role,
      action: 'EXAM_NOTIFICATION_UPDATED',
      target: id,
      details: `Updated notification "${title}"`,
      before,
      after: updated,
      reason: voidReason || undefined,
      ipAddress: extractClientIp(req),
    });

    res.json({ ok: true, notification: updated });
  });

  app.get(
    '/api/exam-notifications/:id/delete-preview',
    requireAuth,
    requirePermission('canView'),
    (req: Request, res: Response) => {
      const id = safeTruncate(req.params.id, 100);
      const preview = computeNotificationDeletePreview(id);
      if (!preview) {
        res.status(404).json({ ok: false, error: 'Exam notification not found.' });
        return;
      }
      res.json({ ok: true, preview });
    },
  );

  app.delete(
    '/api/exam-notifications/:id',
    requireAuth,
    requirePermission('canDelete'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const id = safeTruncate(req.params.id, 100);
      const body = (req.body || {}) as { confirmText?: unknown; reason?: unknown };
      try {
        const result = softDeleteExamNotification({
          id,
          actor,
          confirmText: typeof body.confirmText === 'string' ? body.confirmText : '',
          reason: typeof body.reason === 'string' ? body.reason : '',
          ipAddress: extractClientIp(req),
        });
        res.json({ ok: true, ...result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to delete exam notification.';
        res.status(msg.includes('not found') ? 404 : 400).json({ ok: false, error: msg });
      }
    },
  );

  app.post(
    '/api/exam-notifications/:id/restore',
    requireAuth,
    requirePermission('canDelete'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const id = safeTruncate(req.params.id, 100);
      const body = (req.body || {}) as { reason?: unknown };
      try {
        const notification = restoreExamNotification({
          id,
          actor,
          reason: typeof body.reason === 'string' ? body.reason : '',
          ipAddress: extractClientIp(req),
        });
        res.json({ ok: true, notification });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to restore exam notification.';
        res.status(msg.includes('not found') ? 404 : 400).json({ ok: false, error: msg });
      }
    },
  );

  app.patch(
    '/api/exam-notifications/:id/status',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const id = safeTruncate(req.params.id, 100);
      const before = getExamNotificationById(id);
      if (!before) {
        res.status(404).json({ ok: false, error: 'Exam notification not found.' });
        return;
      }
      const nextStatus = String((req.body || {}).status || '');
      if (nextStatus !== 'draft' && nextStatus !== 'open' && nextStatus !== 'closed') {
        res.status(400).json({ ok: false, error: 'Status must be draft, open, or closed.' });
        return;
      }

      if (nextStatus === 'open') {
        const missing = findMissingNotificationOptionalTargets(
          before.semestersByProgramme,
          before.optionalPapersByTarget || {},
          getAllPaperCatalog(),
        );
        if (missing.length > 0) {
          res.status(400).json({
            ok: false,
            error: `Set required optional paper(s) for ${missing
              .map((m) => `${m.programmeLabel} Sem ${m.semester}`)
              .join(', ')} before opening this notification.`,
          });
          return;
        }
      }

      runInTransaction(() => {
        db.prepare('UPDATE exam_notifications SET status = ?, updated_at = ? WHERE id = ?').run(
          nextStatus,
          new Date().toISOString(),
          id,
        );
        if (nextStatus === 'open') {
          syncRegistrationsAndMatchPayments(id, actor.username, { pruneOutOfWindow: true });
        } else {
          refreshExamFeeClassifications();
        }
      });
      const updated = getExamNotificationById(id)!;
      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'EXAM_NOTIFICATION_STATUS_CHANGED',
        target: id,
        details: `Notification status changed from ${before.status} to ${nextStatus}`,
        before: { status: before.status },
        after: { status: updated.status },
        reason: safeTruncate((req.body || {}).reason, 250) || undefined,
        ipAddress: extractClientIp(req),
      });

      const advanceCandidates =
        nextStatus === 'closed' ? computeAdvanceCandidatesForNotification(updated) : [];

      res.json({ ok: true, notification: updated, advanceCandidates });
    },
  );

  app.put(
    '/api/exam-notifications/:id/optional-papers',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const notificationId = safeTruncate(req.params.id, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      const result = updateNotificationOptionalPapers({
        notificationId,
        optionalPapersByTarget: (body.optionalPapersByTarget || {}) as Record<string, string>,
        confirmOptionalPapers: body.confirmOptionalPapers !== false,
        confirmVoidAcknowledgements: body.confirmVoidAcknowledgements === true,
        reissueAfterVoid: body.reissueAfterVoid !== false,
        reason: typeof body.reason === 'string' ? body.reason : '',
        actor,
        ipAddress: extractClientIp(req),
      });
      if (!result.ok) {
        res.status(result.status).json(result);
        return;
      }
      const payload = buildNotificationCandidatesPayload(result.notification, { skipAutoSync: true });
      res.json({
        ok: true,
        ...payload,
        notification: result.notification,
        voidedCount: result.voidedCount,
        reissuedCount: result.reissuedCount,
      });
    },
  );

  app.get(
    '/api/exam-notifications/:id/reconcile-preview',
    requireAuth,
    requirePermission('canView'),
    (req: Request, res: Response) => {
      const notificationId = safeTruncate(req.params.id, 100);
      const preview = computeReconcilePreview(notificationId);
      if (!preview) {
        res.status(404).json({ ok: false, error: 'Exam notification not found.' });
        return;
      }
      res.json({ ok: true, preview });
    },
  );

  app.post(
    '/api/exam-notifications/:id/reconcile-payments',
    requireAuth,
    requireAddOrEdit,
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const notificationId = safeTruncate(req.params.id, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      try {
        const result = applyReconcileWithBatch({
          notificationId,
          actor,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          ipAddress: extractClientIp(req),
        });
        res.json({
          ok: true,
          batchId: result.batchId,
          preview: result.preview,
          ...result.payload,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to reconcile exam fee payments.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({
          ok: false,
          error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, ''),
        });
      }
    },
  );

  app.post(
    '/api/exam-notifications/:id/candidates/:studentId/recalculate-allocations',
    requireAuth,
    requireAddOrEdit,
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const notificationId = safeTruncate(req.params.id, 100);
      const studentId = safeTruncate(req.params.studentId, 100);
      try {
        const payload = recalculateCandidateAllocations({
          notificationId,
          studentId,
          actor,
          ipAddress: extractClientIp(req),
        });
        res.json({ ok: true, ...payload });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to recalculate student allocations.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
        res.status(status).json({
          ok: false,
          error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, ''),
        });
      }
    },
  );

  app.post(
    '/api/exam-fee-allocations/:id/confirm',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const allocationId = safeTruncate(req.params.id, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      try {
        const out = confirmExamFeeAllocation({
          allocationId,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          actor,
          ipAddress: extractClientIp(req),
        });
        res.json({ ok: true, ...out });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to confirm fee allocation.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
        res.status(status).json({
          ok: false,
          error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, ''),
        });
      }
    },
  );

  app.post(
    '/api/exam-fee-allocations/:id/change-semester',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const allocationId = safeTruncate(req.params.id, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      const targetRegistrationId = safeTruncate(body.targetRegistrationId, 100);
      if (!targetRegistrationId) {
        res.status(400).json({ ok: false, error: 'targetRegistrationId is required.' });
        return;
      }
      try {
        const out = changeAllocationSemester({
          allocationId,
          targetRegistrationId,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          actor,
          ipAddress: extractClientIp(req),
        });
        res.json({ ok: true, ...out });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to change allocation semester.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
        res.status(status).json({
          ok: false,
          error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, ''),
        });
      }
    },
  );

  app.post(
    '/api/exam-notifications/:id/candidates/:studentId/apply-surplus',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const notificationId = safeTruncate(req.params.id, 100);
      const studentId = safeTruncate(req.params.studentId, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      const sourceFeeId = safeTruncate(body.sourceFeeId, 100);
      const targetRegistrationId = safeTruncate(body.targetRegistrationId, 100);
      if (!sourceFeeId || !targetRegistrationId) {
        res.status(400).json({ ok: false, error: 'sourceFeeId and targetRegistrationId are required.' });
        return;
      }
      try {
        const out = applyCrossTypeSurplusSuggestion({
          notificationId,
          studentId,
          sourceFeeId,
          targetRegistrationId,
          amount: body.amount !== undefined && body.amount !== null ? Number(body.amount) : undefined,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          actor,
          ipAddress: extractClientIp(req),
        });
        res.status(201).json({ ok: true, ...out });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to apply cross-type surplus balance.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
        res.status(status).json({
          ok: false,
          error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, ''),
        });
      }
    },
  );

  app.post(
    '/api/exam-fee-allocations/reconcile-batches/:batchId/undo',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const batchId = safeTruncate(req.params.batchId, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      try {
        const result = undoReconcileBatch({
          batchId,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          confirmClosedAdjustment: body.confirmClosedAdjustment === true,
          actor,
          ipAddress: extractClientIp(req),
        });
        res.json({ ok: true, ...result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to undo reconcile batch.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({
          ok: false,
          error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, ''),
        });
      }
    },
  );

  app.get(
    '/api/exam-fee-allocations/targets',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const studentId = safeTruncate(req.query.studentId ?? req.query.student_id, 100);
      const rollNo = safeTruncate(req.query.rollNo ?? req.query.roll_no, 40);
      if (!studentId && !rollNo) {
        res.status(400).json({ ok: false, error: 'studentId or rollNo query parameter is required.' });
        return;
      }
      const targets = getFeeAllocationTargetsForStudent({ studentId, rollNo });
      res.json({ ok: true, targets });
    },
  );

  app.post(
    '/api/exam-fee-allocations/attach',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const body = (req.body || {}) as Record<string, unknown>;
      const examFeeId = safeTruncate(body.examFeeId, 100);
      const registrationId = safeTruncate(body.registrationId, 100);
      if (!examFeeId || !registrationId) {
        res.status(400).json({ ok: false, error: 'examFeeId and registrationId are required.' });
        return;
      }
      try {
        const result = attachExamFeeToRegistration({
          examFeeId,
          registrationId,
          amount: body.amount !== undefined && body.amount !== null ? Number(body.amount) : undefined,
          reason: typeof body.reason === 'string' ? body.reason : '',
          confirmClosedAdjustment: body.confirmClosedAdjustment === true,
          actor,
          ipAddress: extractClientIp(req),
        });
        res.status(201).json({ ok: true, ...result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to attach fee allocation.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  app.post(
    '/api/exam-fee-allocations/:id/move',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const allocationId = safeTruncate(req.params.id, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      const targetRegistrationId = safeTruncate(body.targetRegistrationId, 100);
      if (!targetRegistrationId) {
        res.status(400).json({ ok: false, error: 'targetRegistrationId is required.' });
        return;
      }
      try {
        const result = moveExamFeeAllocation({
          allocationId,
          targetRegistrationId,
          reason: typeof body.reason === 'string' ? body.reason : '',
          confirmClosedAdjustment: body.confirmClosedAdjustment === true,
          actor,
          ipAddress: extractClientIp(req),
        });
        res.json({ ok: true, ...result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to move fee allocation.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  app.post(
    '/api/exam-fee-allocations/:id/unlink',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const allocationId = safeTruncate(req.params.id, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      try {
        const result = unlinkExamFeeAllocation({
          allocationId,
          reason: typeof body.reason === 'string' ? body.reason : '',
          confirmClosedAdjustment: body.confirmClosedAdjustment === true,
          actor,
          ipAddress: extractClientIp(req),
        });
        res.json({ ok: true, ...result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to unlink fee allocation.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  app.post(
    '/api/exam-notifications/:id/acknowledgements/issue',
    requireAuth,
    requireAddOrEdit,
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const notificationId = safeTruncate(req.params.id, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      const studentId = safeTruncate(body.studentId, 100);
      if (!studentId) {
        res.status(400).json({ ok: false, error: 'studentId is required.' });
        return;
      }
      try {
        const acknowledgement = issueNotificationAcknowledgement({
          notificationId,
          studentId,
          partial: body.partial === true,
          reason: typeof body.reason === 'string' ? body.reason : '',
          replacesAckId: typeof body.replacesAckId === 'string' ? body.replacesAckId : '',
          actor,
          ipAddress: extractClientIp(req),
        });
        const notif = getExamNotificationById(notificationId)!;
        const payload = buildNotificationCandidatesPayload(notif, { skipAutoSync: true });
        res.status(201).json({ ok: true, acknowledgement, ...payload });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to issue acknowledgement.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  app.get(
    '/api/exam-notifications/:id/acknowledgements/ready-preview',
    requireAuth,
    requirePermission('canView'),
    (req: Request, res: Response) => {
      const notificationId = safeTruncate(req.params.id, 100);
      try {
        const preview = previewReadyAcknowledgements(notificationId);
        res.json({ ok: true, preview });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to preview ready acknowledgements.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  app.post(
    '/api/exam-notifications/:id/acknowledgements/issue-ready',
    requireAuth,
    requireAddOrEdit,
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const notificationId = safeTruncate(req.params.id, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      try {
        const out = issueReadyAcknowledgements({
          notificationId,
          studentIds: Array.isArray(body.studentIds)
            ? body.studentIds.map((id) => safeTruncate(id, 100)).filter(Boolean)
            : undefined,
          confirm: body.confirm === true,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          actor,
          ipAddress: extractClientIp(req),
        });
        res.status(201).json({ ok: true, ...out });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to batch-issue ready acknowledgements.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  app.post(
    '/api/exam-notifications/:id/acknowledgements/:ackId/void',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const notificationId = safeTruncate(req.params.id, 100);
      const ackId = safeTruncate(req.params.ackId, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      try {
        const result = voidNotificationAcknowledgement({
          notificationId,
          ackId,
          reason: typeof body.reason === 'string' ? body.reason : '',
          reissue: body.reissue === true,
          actor,
          ipAddress: extractClientIp(req),
        });
        const notif = getExamNotificationById(notificationId)!;
        const payload = buildNotificationCandidatesPayload(notif, { skipAutoSync: true });
        res.json({ ok: true, ...result, ...payload });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to void acknowledgement.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  app.post(
    '/api/exam-notifications/:id/acknowledgements/:ackId/reissue-with-regno',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const notificationId = safeTruncate(req.params.id, 100);
      const ackId = safeTruncate(req.params.ackId, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      try {
        const result = reissueAcknowledgementWithRegNo({
          notificationId,
          ackId,
          reason: typeof body.reason === 'string' ? body.reason : '',
          actor,
          ipAddress: extractClientIp(req),
        });
        const notif = getExamNotificationById(notificationId)!;
        const payload = buildNotificationCandidatesPayload(notif, { skipAutoSync: true });
        res.json({ ok: true, ...result, ...payload });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to reissue acknowledgement.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  app.get(
    '/api/exam-notifications/:id/dd-report',
    requireAuth,
    requirePermission('canView'),
    (req: Request, res: Response) => {
      const notificationId = safeTruncate(req.params.id, 100);
      try {
        const report = buildNotificationDdReport(notificationId);
        res.json({ ok: true, report });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to build DD report.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  app.post(
    '/api/exam-notifications/:id/acknowledgements/:ackId/hide-draft',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const notificationId = safeTruncate(req.params.id, 100);
      const ackId = safeTruncate(req.params.ackId, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      const includeHidden =
        req.query.include_hidden === '1' ||
        req.query.include_hidden === 'true' ||
        body.includeHidden === true;
      try {
        const result = hideDraftOrPartialAcknowledgement({
          notificationId,
          ackId,
          reason: typeof body.reason === 'string' ? body.reason : '',
          actor,
          ipAddress: extractClientIp(req),
        });
        const notif = getExamNotificationById(notificationId)!;
        const payload = buildNotificationCandidatesPayload(notif, {
          skipAutoSync: true,
          includeHiddenAcknowledgements: includeHidden,
        });
        res.json({ ok: true, ...result, ...payload });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to hide draft/partial acknowledgement.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  app.options('/api/exams/eligibility', (req: Request, res: Response) => {
    applyFeeCounterCors(req, res);
    res.status(204).end();
  });

  app.get('/api/exams/eligibility', (req: Request, res: Response, next: NextFunction) => {
    applyFeeCounterCors(req, res);
    const runHandler = () => {
      const rollNo = safeTruncate(req.query.roll_no ?? req.query.rollNo, 40);
      if (!rollNo) {
        res.status(400).json({ ok: false, error: 'roll_no query parameter is required.' });
        return;
      }
      const notificationId = safeTruncate(req.query.notification_id ?? req.query.notificationId, 100);
      const result = buildStudentEligibilityForApi({
        rollNo,
        notificationId: notificationId || undefined,
      });
      if (!result) {
        res.status(404).json({ ok: false, error: `Active student "${rollNo}" not found.` });
        return;
      }
      res.json(result);
    };

    if (req.headers['x-api-key'] !== undefined && verifyExamFeeApiKey) {
      const keyRes = verifyExamFeeApiKey(req);
      if (!keyRes.ok) {
        res.status(keyRes.status).json({ ok: false, error: keyRes.error });
        return;
      }
      runHandler();
      return;
    }

    requireAuth(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }
      runHandler();
    });
  });

  const runWithCounterKeyOrAuth = (
    req: Request,
    res: Response,
    next: NextFunction,
    handler: (actor?: { id: string | null; username: string; role: string }) => void,
  ): void => {
    applyFeeCounterCors(req, res);
    if (req.headers['x-api-key'] !== undefined && verifyExamFeeApiKey) {
      const keyRes = verifyExamFeeApiKey(req);
      if (!keyRes.ok) {
        res.status(keyRes.status).json({ ok: false, error: keyRes.error, message: keyRes.error });
        return;
      }
      handler({ id: null, username: 'fee-counter', role: 'system' });
      return;
    }

    requireAuth(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }
      const u = (req as NotificationAuthRequest).authUser;
      handler(u ? { id: u.id, username: u.username, role: u.role } : undefined);
    });
  };

  app.options('/api/exams/acknowledgement/status', (req: Request, res: Response) => {
    applyFeeCounterCors(req, res);
    res.status(204).end();
  });

  app.get('/api/exams/acknowledgement/status', (req: Request, res: Response, next: NextFunction) => {
    runWithCounterKeyOrAuth(req, res, next, () => {
      res.setHeader('Cache-Control', 'no-store');
      const studentId = safeTruncate(req.query.student_id ?? req.query.studentId, 100);
      const rollNo = safeTruncate(req.query.roll_no ?? req.query.rollNo, 60);
      const regNo = safeTruncate(req.query.reg_no ?? req.query.regNo, 60);
      const aadhaarNo = safeTruncate(req.query.aadhaar_no ?? req.query.aadhaarNo, 40);
      const receiptNo = safeTruncate(req.query.receipt_no ?? req.query.receiptNo, 80);
      const notificationId = safeTruncate(req.query.notification_id ?? req.query.notificationId, 100);
      if (!studentId && !rollNo && !regNo && !aadhaarNo && !receiptNo) {
        const errMsg =
          'At least one identifier (student_id, roll_no, reg_no, aadhaar_no, or receipt_no) is required.';
        res.status(400).json({
          ok: false,
          error: errMsg,
          message: errMsg,
        });
        return;
      }
      const data = buildCounterAcknowledgementStatus({
        studentId: studentId || undefined,
        rollNo: rollNo || undefined,
        regNo: regNo || undefined,
        aadhaarNo: aadhaarNo || undefined,
        receiptNo: receiptNo || undefined,
        notificationId: notificationId || undefined,
      });
      res.json(data);
    });
  });

  app.options('/api/exams/acknowledgement/print', (req: Request, res: Response) => {
    applyFeeCounterCors(req, res);
    res.status(204).end();
  });

  app.get('/api/exams/acknowledgement/print', (req: Request, res: Response, next: NextFunction) => {
    runWithCounterKeyOrAuth(req, res, next, () => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const studentId = safeTruncate(req.query.student_id ?? req.query.studentId, 100);
      const rollNo = safeTruncate(req.query.roll_no ?? req.query.rollNo, 60);
      const regNo = safeTruncate(req.query.reg_no ?? req.query.regNo, 60);
      const aadhaarNo = safeTruncate(req.query.aadhaar_no ?? req.query.aadhaarNo, 40);
      const receiptNo = safeTruncate(req.query.receipt_no ?? req.query.receiptNo, 80);
      const notificationId = safeTruncate(req.query.notification_id ?? req.query.notificationId, 100);
      const { statusCode, html } = renderCounterAcknowledgementPrintSlip({
        studentId: studentId || undefined,
        rollNo: rollNo || undefined,
        regNo: regNo || undefined,
        aadhaarNo: aadhaarNo || undefined,
        receiptNo: receiptNo || undefined,
        notificationId: notificationId || undefined,
      });
      res.status(statusCode).send(html);
    });
  });

  app.options('/api/exams/acknowledgement/issue', (req: Request, res: Response) => {
    applyFeeCounterCors(req, res);
    res.status(204).end();
  });

  app.post('/api/exams/acknowledgement/issue', (req: Request, res: Response, next: NextFunction) => {
    runWithCounterKeyOrAuth(req, res, next, (actor) => {
      res.setHeader('Cache-Control', 'no-store');
      if (process.env.COUNTER_CAN_ISSUE_ACK !== 'true') {
        const errMsg =
          'Counter acknowledgement issuing is disabled (COUNTER_CAN_ISSUE_ACK is not enabled).';
        res.status(403).json({
          ok: false,
          error: errMsg,
          message: errMsg,
        });
        return;
      }
      const body = (req.body || {}) as Record<string, unknown>;
      const studentIdParam = safeTruncate(body.student_id ?? body.studentId, 100);
      const rollNo = safeTruncate(body.roll_no ?? body.rollNo, 60);
      const regNo = safeTruncate(body.reg_no ?? body.regNo, 60);
      const aadhaarNo = safeTruncate(body.aadhaar_no ?? body.aadhaarNo, 40);
      const receiptNo = safeTruncate(body.receipt_no ?? body.receiptNo, 80);
      const resolved = resolveStudentForCounterQuery({
        studentId: studentIdParam || undefined,
        rollNo: rollNo || undefined,
        regNo: regNo || undefined,
        aadhaarNo: aadhaarNo || undefined,
        receiptNo: receiptNo || undefined,
      });
      if (!resolved) {
        const errMsg = receiptNo
          ? `Active student not found for receipt "${receiptNo}".`
          : 'Active student not found.';
        res.status(404).json({ ok: false, error: errMsg, message: errMsg });
        return;
      }
      const notifId = safeTruncate(body.notification_id ?? body.notificationId, 100);
      const notif = pickNotificationForCounterQuery(
        resolved.id,
        notifId || undefined,
        receiptNo || undefined,
      );
      if (!notif) {
        const errMsg = 'Exam notification not found.';
        res.status(404).json({ ok: false, error: errMsg, message: errMsg });
        return;
      }
      try {
        const acknowledgement = issueNotificationAcknowledgement({
          notificationId: notif.id,
          studentId: resolved.id,
          partial: body.partial === true,
          reason: typeof body.reason === 'string' ? body.reason : 'Issued via fee counter endpoint',
          actor: actor || { id: null, username: 'fee-counter', role: 'system' },
          ipAddress: extractClientIp(req),
        });
        res.status(201).json({ ok: true, acknowledgement });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to issue acknowledgement.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
        const cleanMsg = msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '');
        res.status(status).json({
          ok: false,
          error: cleanMsg,
          message: cleanMsg,
        });
      }
    });
  });

  app.get(
    '/api/exam-notifications/:id/advance-preview',
    requireAuth,
    requirePermission('canView'),
    (req: Request, res: Response) => {
      const id = safeTruncate(req.params.id, 100);
      const notif = getExamNotificationById(id);
      if (!notif) {
        res.status(404).json({ ok: false, error: 'Exam notification not found.' });
        return;
      }
      const advanceCandidates = computeAdvanceCandidatesForNotification(notif);
      res.json({ ok: true, advanceCandidates });
    },
  );

  app.post(
    '/api/exam-notifications/:id/advance-batches',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const id = safeTruncate(req.params.id, 100);
      const notif = getExamNotificationById(id);
      if (!notif) {
        res.status(404).json({ ok: false, error: 'Exam notification not found.' });
        return;
      }
      if (notif.status !== 'closed') {
        res.status(400).json({
          ok: false,
          error: 'Close the notification before advancing batch semesters.',
        });
        return;
      }

      const body = (req.body || {}) as { batchIds?: unknown; reason?: unknown };
      const requestedIds = Array.isArray(body.batchIds)
        ? new Set(body.batchIds.map((x) => safeTruncate(x, 120)).filter(Boolean))
        : null;
      const reason =
        safeTruncate(body.reason, 250) ||
        `Advanced batch semester after closing notification "${notif.title}"`;

      const eligibleCandidates = computeAdvanceCandidatesForNotification(notif).filter((c) =>
        requestedIds ? requestedIds.has(c.id) : true,
      );
      if (eligibleCandidates.length === 0) {
        res.status(400).json({ ok: false, error: 'No eligible batches selected to advance.' });
        return;
      }

      const nowIso = new Date().toISOString();
      const advancedTransitions: Array<{ batch: string; from: number; to: number }> = [];

      runInTransaction(() => {
        const getStmt = db.prepare('SELECT * FROM batch_semester_progress WHERE id = ?');
        const updStmt = db.prepare(
          `UPDATE batch_semester_progress SET
            current_semester = ?,
            additional_semesters_json = '[]',
            confirmed = 1,
            history_json = ?,
            updated_by = ?,
            updated_at = ?
          WHERE id = ?`,
        );

        for (const cand of eligibleCandidates) {
          const row = getStmt.get(cand.id) as unknown as Record<string, unknown> | undefined;
          if (!row) continue;
          const prevSem = Number(row.current_semester) || 0;
          if (prevSem !== cand.currentSemester) continue;
          const history = safeJsonParse<BatchSemesterHistoryEntry[]>(row.history_json, []);
          history.unshift({
            previousSemester: prevSem,
            nextSemester: cand.nextSemester,
            action: 'advance',
            notificationId: id,
            reason,
            updatedBy: actor.username,
            updatedAt: nowIso,
          });
          updStmt.run(
            cand.nextSemester,
            JSON.stringify(history.slice(0, 40)),
            actor.username,
            nowIso,
            cand.id,
          );
          advancedTransitions.push({ batch: cand.batch, from: prevSem, to: cand.nextSemester });
        }

        db.prepare(
          'UPDATE exam_notifications SET batches_advanced_at = ?, updated_at = ? WHERE id = ?',
        ).run(nowIso, nowIso, id);
      });

      const updatedNotif = getExamNotificationById(id)!;
      const batchSemesters = ensureBatchSemesterProgressSeeded(actor.username);

      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'BATCH_SEMESTERS_ADVANCED',
        target: id,
        details: `Advanced ${advancedTransitions.length} batch(es) from notification "${notif.title}"`,
        after: advancedTransitions,
        reason,
        ipAddress: extractClientIp(req),
      });

      res.json({
        ok: true,
        notification: updatedNotif,
        advancedCount: advancedTransitions.length,
        batchSemesters,
      });
    },
  );

  app.put(
    '/api/exam-notifications/:id/fee-schedule',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const id = safeTruncate(req.params.id, 100);
      const before = getExamNotificationById(id);
      if (!before) {
        res.status(404).json({ ok: false, error: 'Exam notification not found.' });
        return;
      }

      let feeParsed: ReturnType<typeof parseFeeScheduleBody>;
      try {
        feeParsed = parseFeeScheduleBody((req.body || {}) as Record<string, unknown>);
      } catch (err) {
        res.status(400).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid fee schedule values.',
        });
        return;
      }

      const nowIso = new Date().toISOString();
      const existingSched = db
        .prepare('SELECT id FROM exam_fee_schedules WHERE notification_id = ?')
        .get(id) as unknown as { id: string } | undefined;

      if (existingSched) {
        db.prepare(
          `UPDATE exam_fee_schedules SET
            regular_fee_per_semester = ?,
            supplementary_tier1_fee = ?,
            supplementary_tier2_fee = ?,
            supplementary_tier3_plus_fee = ?,
            supplementary_seminar_flat_fee = ?,
            improvement_fee = ?,
            other_fees_json = ?,
            late_fee_tiers_json = ?,
            updated_by = ?,
            updated_at = ?
          WHERE notification_id = ?`,
        ).run(
          feeParsed.regularFeePerSemester,
          feeParsed.supplementaryTier1Fee,
          feeParsed.supplementaryTier2Fee,
          feeParsed.supplementaryTier3PlusFee,
          feeParsed.supplementarySeminarFlatFee,
          feeParsed.improvementFee,
          JSON.stringify(feeParsed.otherFees),
          JSON.stringify(feeParsed.lateFeeTiers),
          actor.username,
          nowIso,
          id,
        );
      } else {
        db.prepare(
          `INSERT INTO exam_fee_schedules (
            id, notification_id,
            regular_fee_per_semester, supplementary_tier1_fee, supplementary_tier2_fee,
            supplementary_tier3_plus_fee, supplementary_seminar_flat_fee,
            improvement_fee, other_fees_json, late_fee_tiers_json,
            updated_by, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          `sched_${crypto.randomUUID()}`,
          id,
          feeParsed.regularFeePerSemester,
          feeParsed.supplementaryTier1Fee,
          feeParsed.supplementaryTier2Fee,
          feeParsed.supplementaryTier3PlusFee,
          feeParsed.supplementarySeminarFlatFee,
          feeParsed.improvementFee,
          JSON.stringify(feeParsed.otherFees),
          JSON.stringify(feeParsed.lateFeeTiers),
          actor.username,
          nowIso,
        );
      }

      if (before.status === 'open') {
        syncRegistrationsAndMatchPayments(id, actor.username, { pruneOutOfWindow: true });
      } else {
        refreshExamFeeClassifications();
      }
      const updated = getExamNotificationById(id)!;
      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'EXAM_FEE_SCHEDULE_UPDATED',
        target: id,
        details: `Updated fee schedule for "${before.title}"`,
        before: before.feeSchedule,
        after: updated.feeSchedule,
        ipAddress: extractClientIp(req),
      });

      res.json({ ok: true, notification: updated });
    },
  );

  app.get('/api/exam-notifications/:id/file', requireAuth, requirePermission('canView'), (req: Request, res: Response) => {
    const id = safeTruncate(req.params.id, 100);
    const row = db
      .prepare('SELECT file_path, source_file_name, source_mime_type FROM exam_notifications WHERE id = ?')
      .get(id) as unknown as
      | { file_path: string; source_file_name: string; source_mime_type: string }
      | undefined;

    if (!row || !row.file_path) {
      res.status(404).json({ ok: false, error: 'Notification file not found.' });
      return;
    }

    const fullPath = resolveSafeNotificationFilePath(row.file_path);
    if (!fullPath || !fs.existsSync(fullPath)) {
      res.status(404).json({ ok: false, error: 'Notification file missing on disk.' });
      return;
    }

    const buf = fs.readFileSync(fullPath);
    const safeName = (row.source_file_name || 'notification.pdf').replace(/["\r\n]/g, '');
    res.setHeader('Content-Type', row.source_mime_type || 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buf);
  });

  app.get('/api/exam-notifications/:id/candidates', requireAuth, requirePermission('canView'), (req: Request, res: Response) => {
    const id = safeTruncate(req.params.id, 100);
    const notification = getExamNotificationById(id);
    if (!notification) {
      res.status(404).json({ ok: false, error: 'Exam notification not found.' });
      return;
    }
    const includeHidden =
      req.query.include_hidden === '1' || req.query.include_hidden === 'true';
    const forceSync =
      req.query.force_sync === '1' || req.query.force_sync === 'true';
    const knownVersion = safeTruncate(req.query.known_version, 40);
    const sinceSeq = Number(req.query.since_seq || 0);

    const outcome = getCandidatesDeltaOrFullResponse(notification, {
      knownVersion,
      sinceSeq: Number.isFinite(sinceSeq) ? sinceSeq : 0,
      includeHiddenAcknowledgements: includeHidden,
      forceSync,
    });

    if (outcome.kind === 'unchanged') {
      res.json({ ok: true, unchanged: true, version: outcome.version, deltaSeq: outcome.deltaSeq });
      return;
    }
    if (outcome.kind === 'delta') {
      res.json({
        ok: true,
        mode: 'delta',
        cacheVersion: outcome.cacheVersion,
        deltaSeq: outcome.deltaSeq,
        changedStudentIds: outcome.changedStudentIds,
        changedRegular: outcome.changedRegular,
        changedArrears: outcome.changedArrears,
        changedCombined: outcome.changedCombined,
        acknowledgements: outcome.acknowledgements,
        summary: outcome.summary,
        latestReconcileBatch: outcome.latestReconcileBatch,
      });
      return;
    }

    res.json({ ok: true, mode: 'full', ...outcome.payload });
  });

  app.put(
    '/api/exam-notifications/:id/supplementary-selection',
    requireAuth,
    requireAddOrEdit,
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const notificationId = safeTruncate(req.params.id, 100);
      const notif = getExamNotificationById(notificationId);
      if (!notif) {
        res.status(404).json({ ok: false, error: 'Exam notification not found.' });
        return;
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const studentId = safeTruncate(body.studentId, 100);
      if (!studentId || !Array.isArray(body.selectedPaperCodes)) {
        res.status(400).json({
          ok: false,
          error: 'studentId and selectedPaperCodes array are required.',
        });
        return;
      }

      const selectedPaperCodes = Array.from(
        new Set(
          body.selectedPaperCodes
            .map((c) => safeTruncate(c, 40).toUpperCase())
            .filter(Boolean),
        ),
      );
      const rawUnticked = body.untickedReasons;
      const untickedReasons: Record<string, string> = {};
      if (rawUnticked && typeof rawUnticked === 'object' && !Array.isArray(rawUnticked)) {
        for (const [k, v] of Object.entries(rawUnticked as Record<string, unknown>)) {
          const code = safeTruncate(k, 40).toUpperCase();
          const note = safeTruncate(v, 220);
          if (code && note) untickedReasons[code] = note;
        }
      }

      const customReason = safeTruncate(body.reason, 250);
      const payloadBefore = buildNotificationCandidatesPayload(notif, { skipAutoSync: true });
      const stuBefore = payloadBefore.arrears.find((c) => c.studentId === studentId);
      const selectedSet = new Set(selectedPaperCodes);
      const untickedPapers = stuBefore
        ? stuBefore.papers.filter((p) => !selectedSet.has(p.paperCode.toUpperCase()))
        : [];
      for (const up of untickedPapers) {
        const upCode = up.paperCode.toUpperCase();
        if (!untickedReasons[upCode] && !customReason) {
          res.status(400).json({
            ok: false,
            error: `A reason is required when unticking supplementary paper ${upCode}.`,
          });
          return;
        }
        if (!untickedReasons[upCode] && customReason) {
          untickedReasons[upCode] = customReason;
        }
      }

      const reason =
        customReason ||
        Object.values(untickedReasons)[0] ||
        'Supplementary paper selection updated';
      const nowIso = new Date().toISOString();

      const before = db
        .prepare(
          'SELECT * FROM student_supplementary_selections WHERE notification_id = ? AND student_id = ?',
        )
        .get(notificationId, studentId);

      db.prepare(
        `INSERT INTO student_supplementary_selections (
          id, notification_id, student_id, selected_paper_codes_json, unticked_reasons_json,
          updated_by, reason, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(notification_id, student_id) DO UPDATE SET
          selected_paper_codes_json = excluded.selected_paper_codes_json,
          unticked_reasons_json = excluded.unticked_reasons_json,
          updated_by = excluded.updated_by,
          reason = excluded.reason,
          updated_at = excluded.updated_at`,
      ).run(
        `ssel_${crypto.randomUUID()}`,
        notificationId,
        studentId,
        JSON.stringify(selectedPaperCodes),
        JSON.stringify(untickedReasons),
        actor.username,
        reason,
        nowIso,
      );

      syncRegistrationsAndMatchPayments(notificationId, actor.username, { pruneOutOfWindow: true });

      const after = db
        .prepare(
          'SELECT * FROM student_supplementary_selections WHERE notification_id = ? AND student_id = ?',
        )
        .get(notificationId, studentId);

      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'SUPPLEMENTARY_SELECTION_UPDATED',
        target: `${notificationId}:${studentId}`,
        details: `Selected ${selectedPaperCodes.length} supplementary paper(s)${
          untickedPapers.length > 0 ? ` (unticked ${untickedPapers.length})` : ''
        }`,
        before,
        after,
        reason,
        ipAddress: extractClientIp(req),
      });

      const payloadAfter = buildNotificationCandidatesPayload(notif, { skipAutoSync: true });
      res.json({ ok: true, selection: after, ...payloadAfter });
    },
  );

  // --- Student Semester Overrides, Optional Choices, & Manual Arrear Adjustments ---

  app.put(
    '/api/students/:id/semester-override',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const studentId = safeTruncate(req.params.id, 100);
      const stuRow = db
        .prepare('SELECT id, reg_no, course FROM students WHERE id = ? AND deleted = 0')
        .get(studentId) as unknown as { id: string; reg_no: string; course: string } | undefined;
      if (!stuRow) {
        res.status(404).json({ ok: false, error: 'Student not found.' });
        return;
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const overrideSemester = Number(body.overrideSemester);
      const maxSem = stuRow.course.includes('5') ? 10 : 6;
      if (!Number.isInteger(overrideSemester) || overrideSemester < 1 || overrideSemester > maxSem) {
        res.status(400).json({ ok: false, error: `Override semester must be between 1 and ${maxSem}.` });
        return;
      }
      const additionalSemesters = sanitizeSemesterArray(body.additionalSemesters, maxSem).filter(
        (s) => s !== overrideSemester,
      );
      const reason = safeTruncate(body.reason, 250);
      if (!reason) {
        res.status(400).json({ ok: false, error: 'A reason is required for semester overrides.' });
        return;
      }

      const nowIso = new Date().toISOString();
      const before = db
        .prepare('SELECT * FROM student_semester_overrides WHERE student_id = ?')
        .get(studentId);

      db.prepare(
        `INSERT INTO student_semester_overrides (
          student_id, academic_year, term, override_semester, additional_semesters_json,
          reason, updated_by, updated_at
        ) VALUES (?, '', '', ?, ?, ?, ?, ?)
        ON CONFLICT(student_id) DO UPDATE SET
          override_semester = excluded.override_semester,
          additional_semesters_json = excluded.additional_semesters_json,
          reason = excluded.reason,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at`,
      ).run(
        studentId,
        overrideSemester,
        JSON.stringify(additionalSemesters),
        reason,
        actor.username,
        nowIso,
      );

      const after = db
        .prepare('SELECT * FROM student_semester_overrides WHERE student_id = ?')
        .get(studentId);

      try {
        ensureRegistrationsAndAllocateForStudents({
          studentIds: [studentId],
          actorUsername: actor.username,
        });
      } catch (allocErr) {
        console.error('[ExamNotifications] Semester override auto-allocate warning:', allocErr);
      }

      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'STUDENT_SEMESTER_OVERRIDE_SET',
        target: stuRow.reg_no,
        details: `Set semester override to Sem ${overrideSemester} for ${stuRow.reg_no}`,
        before,
        after,
        reason,
        ipAddress: extractClientIp(req),
      });

      res.json({ ok: true, override: after });
    },
  );

  app.delete(
    '/api/students/:id/semester-override',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const studentId = safeTruncate(req.params.id, 100);
      const before = db
        .prepare('SELECT * FROM student_semester_overrides WHERE student_id = ?')
        .get(studentId);
      if (!before) {
        res.status(404).json({ ok: false, error: 'No semester override found for this student.' });
        return;
      }
      const reason = safeTruncate((req.body || {}).reason ?? req.query.reason, 250) || 'Override cleared';
      db.prepare('DELETE FROM student_semester_overrides WHERE student_id = ?').run(studentId);

      try {
        ensureRegistrationsAndAllocateForStudents({
          studentIds: [studentId],
          actorUsername: actor.username,
        });
      } catch (allocErr) {
        console.error('[ExamNotifications] Semester override clear auto-allocate warning:', allocErr);
      }

      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'STUDENT_SEMESTER_OVERRIDE_CLEARED',
        target: studentId,
        details: `Cleared manual semester override for student ${studentId}`,
        before,
        after: null,
        reason,
        ipAddress: extractClientIp(req),
      });

      res.json({ ok: true });
    },
  );

  app.put(
    '/api/students/:id/optional-choice',
    requireAuth,
    requireAddOrEdit,
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const studentId = safeTruncate(req.params.id, 100);
      const stuRow = db
        .prepare('SELECT id, reg_no, course FROM students WHERE id = ? AND deleted = 0')
        .get(studentId) as unknown as { id: string; reg_no: string; course: string } | undefined;
      if (!stuRow) {
        res.status(404).json({ ok: false, error: 'Student not found.' });
        return;
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const semester = Number(body.semester);
      const paperCode = safeTruncate(body.paperCode, 30).toUpperCase();
      if (!Number.isInteger(semester) || semester < 1 || !paperCode) {
        res.status(400).json({ ok: false, error: 'Valid semester and paperCode are required.' });
        return;
      }

      const catPaper = db
        .prepare('SELECT * FROM paper_catalog WHERE paper_code = ? AND semester = ? AND paper_type = ?')
        .get(paperCode, semester, 'optional') as unknown as Record<string, unknown> | undefined;
      if (!catPaper) {
        res.status(400).json({
          ok: false,
          error: `Optional paper ${paperCode} not found in Semester ${semester} catalog.`,
        });
        return;
      }

      const optionalGroup = String(catPaper.optional_group || '');
      const isException = body.isException !== false;
      const reason = safeTruncate(body.reason, 250);
      if (isException && !reason) {
        res.status(400).json({
          ok: false,
          error: 'A mandatory reason is required for a per-student optional paper exception.',
        });
        return;
      }
      const effectiveReason = reason || 'Optional paper selection saved';
      const nowIso = new Date().toISOString();

      const before = db
        .prepare(
          'SELECT * FROM student_optional_choices WHERE student_id = ? AND semester = ? AND optional_group = ?',
        )
        .get(studentId, semester, optionalGroup);

      db.prepare(
        `INSERT INTO student_optional_choices (
          id, student_id, roll_no, programme, semester, optional_group, paper_code,
          chosen_by, reason, is_exception, source, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(student_id, semester, optional_group) DO UPDATE SET
          paper_code = excluded.paper_code,
          chosen_by = excluded.chosen_by,
          reason = excluded.reason,
          is_exception = excluded.is_exception,
          source = excluded.source,
          updated_at = excluded.updated_at`,
      ).run(
        `opt_${crypto.randomUUID()}`,
        studentId,
        stuRow.reg_no,
        String(catPaper.programme),
        semester,
        optionalGroup,
        paperCode,
        actor.username,
        effectiveReason,
        isException ? 1 : 0,
        isException ? 'manual_exception' : 'manual',
        nowIso,
      );

      const after = db
        .prepare(
          'SELECT * FROM student_optional_choices WHERE student_id = ? AND semester = ? AND optional_group = ?',
        )
        .get(studentId, semester, optionalGroup);

      reconcileAllOpenNotificationsForExamFees(actor.username);

      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: isException ? 'STUDENT_OPTIONAL_EXCEPTION_SET' : 'STUDENT_OPTIONAL_CHOICE_SET',
        target: `${stuRow.reg_no} Sem ${semester}`,
        details: `Selected optional paper ${paperCode} (${catPaper.paper_name})${
          isException ? ' [Student Exception]' : ''
        }`,
        before,
        after,
        reason: effectiveReason,
        ipAddress: extractClientIp(req),
      });

      res.json({ ok: true, choice: after });
    },
  );

  app.post(
    '/api/exam-notifications/:id/arrear-adjustments',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const notificationId = safeTruncate(req.params.id, 100);
      const notif = getExamNotificationById(notificationId);
      if (!notif) {
        res.status(404).json({ ok: false, error: 'Exam notification not found.' });
        return;
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const studentId = safeTruncate(body.studentId, 100);
      const semester = Number(body.semester);
      const paperCode = safeTruncate(body.paperCode, 30).toUpperCase();
      const action = body.action === 'remove' ? 'remove' : body.action === 'add' ? 'add' : '';
      const reason = safeTruncate(body.reason, 250);

      if (!studentId || !Number.isInteger(semester) || semester < 1 || !paperCode || !action) {
        res.status(400).json({
          ok: false,
          error: 'studentId, semester, paperCode, and action (add/remove) are required.',
        });
        return;
      }
      if (!reason) {
        res.status(400).json({
          ok: false,
          error: 'A reason is required for manual arrear adjustments.',
        });
        return;
      }

      const catPaper = db
        .prepare('SELECT paper_name FROM paper_catalog WHERE paper_code = ?')
        .get(paperCode) as unknown as { paper_name: string } | undefined;
      const paperName = safeTruncate(body.paperName || catPaper?.paper_name || paperCode, 220);
      const nowIso = new Date().toISOString();
      const adjId = `adj_${crypto.randomUUID()}`;

      db.prepare(
        `INSERT INTO student_arrear_adjustments (
          id, notification_id, student_id, semester, paper_code, paper_name,
          action, reason, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(notification_id, student_id, paper_code) DO UPDATE SET
          semester = excluded.semester,
          paper_name = excluded.paper_name,
          action = excluded.action,
          reason = excluded.reason,
          created_by = excluded.created_by,
          created_at = excluded.created_at`,
      ).run(
        adjId,
        notificationId,
        studentId,
        semester,
        paperCode,
        paperName,
        action,
        reason,
        actor.username,
        nowIso,
      );

      const saved = db
        .prepare(
          'SELECT * FROM student_arrear_adjustments WHERE notification_id = ? AND student_id = ? AND paper_code = ?',
        )
        .get(notificationId, studentId, paperCode);

      if (notif.status === 'open') {
        syncRegistrationsAndMatchPayments(notificationId, actor.username, { pruneOutOfWindow: true });
      }

      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'ARREAR_PAPER_ADJUSTMENT_SAVED',
        target: `${notificationId}:${studentId}:${paperCode}`,
        details: `${action.toUpperCase()} arrear paper ${paperCode} (Sem ${semester})`,
        after: saved,
        reason,
        ipAddress: extractClientIp(req),
      });

      res.status(201).json({ ok: true, adjustment: saved });
    },
  );

  app.delete(
    '/api/exam-notifications/:id/arrear-adjustments/:adjId',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as NotificationAuthRequest).authUser!;
      const notificationId = safeTruncate(req.params.id, 100);
      const adjId = safeTruncate(req.params.adjId, 100);
      const existing = db
        .prepare('SELECT * FROM student_arrear_adjustments WHERE id = ? AND notification_id = ?')
        .get(adjId, notificationId);
      if (!existing) {
        res.status(404).json({ ok: false, error: 'Arrear adjustment not found.' });
        return;
      }

      const reason =
        safeTruncate((req.body || {}).reason ?? req.query.reason, 250) ||
        'Manual arrear adjustment reverted';
      db.prepare('DELETE FROM student_arrear_adjustments WHERE id = ?').run(adjId);
      const notifNow = getExamNotificationById(notificationId);
      if (notifNow?.status === 'open') {
        syncRegistrationsAndMatchPayments(notificationId, actor.username, { pruneOutOfWindow: true });
      }

      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'ARREAR_PAPER_ADJUSTMENT_DELETED',
        target: `${notificationId}:${adjId}`,
        details: `Reverted manual arrear adjustment ${adjId}`,
        before: existing,
        after: null,
        reason,
        ipAddress: extractClientIp(req),
      });

      res.json({ ok: true });
    },
  );

  // --- Revaluation Management (Strictly Isolated from Regular / Supplementary Exam Fees) ---

  app.get('/api/revaluation/exams', requireAuth, requirePermission('canView'), (_req: Request, res: Response) => {
    try {
      res.json({ ok: true, exams: getRevaluationExamEligibilityList() });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to load revaluation exams.',
      });
    }
  });

  app.post('/api/revaluation/detect-from-results', requireAuth, requireAddOrEdit, (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    try {
      const lookbackDays = Number((req.body || {}).lookbackDays);
      const summary = ensureAutoRevaluationFromResults({
        lookbackDays: Number.isFinite(lookbackDays) && lookbackDays > 0 ? lookbackDays : 30,
        actorUsername: actor.username,
      });
      res.json({ ok: true, ...summary });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to detect revaluation sessions from stored results.',
      });
    }
  });

  app.get('/api/revaluation/:notificationId', requireAuth, requirePermission('canView'), (req: Request, res: Response) => {
    try {
      const notificationId = safeTruncate(req.params.notificationId, 100);
      const includeHidden = req.query.includeHidden === '1' || req.query.includeHidden === 'true';
      const dashboard = getRevaluationDashboard(notificationId, { includeHidden });
      if (!dashboard) {
        res.status(404).json({ ok: false, error: 'Exam notification not found.' });
        return;
      }
      res.json({ ok: true, dashboard });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to load revaluation dashboard.',
      });
    }
  });

  app.post('/api/revaluation/:notificationId/applications', requireAuth, requireAddOrEdit, (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    try {
      const notificationId = safeTruncate(req.params.notificationId, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      const rawPapers = Array.isArray(body.selectedPapers) ? body.selectedPapers : [];
      const selectedPapers: Array<{ semester: number; paperCode: string; paperName?: string }> = [];
      for (const item of rawPapers) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const sem = Number(obj.semester);
        const code = safeTruncate(obj.paperCode, 40).toUpperCase();
        const name = safeTruncate(obj.paperName, 240);
        if (Number.isInteger(sem) && sem >= 1 && code) {
          selectedPapers.push({ semester: sem, paperCode: code, paperName: name || undefined });
        }
      }
      const application = upsertRevaluationApplication({
        notificationId,
        studentId: safeTruncate(body.studentId, 100),
        rollNo: safeTruncate(body.rollNo, 40),
        selectedPapers,
        notes: safeTruncate(body.notes, 300),
        actor,
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true, application });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save revaluation application.';
      const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
      res.status(status).json({
        ok: false,
        error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, ''),
      });
    }
  });

  app.delete('/api/revaluation/:notificationId/applications/:appId', requireAuth, requireAddOrEdit, (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    try {
      const notificationId = safeTruncate(req.params.notificationId, 100);
      const appId = safeTruncate(req.params.appId, 100);
      const reason = safeTruncate((req.body || {}).reason ?? req.query.reason, 250) || 'Withdrawn by staff';
      deleteRevaluationApplication({
        notificationId,
        applicationId: appId,
        reason,
        actor,
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete revaluation application.';
      const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
      res.status(status).json({
        ok: false,
        error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, ''),
      });
    }
  });

  app.post('/api/revaluation/:notificationId/reconcile', requireAuth, requireAddOrEdit, (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    try {
      const notificationId = safeTruncate(req.params.notificationId, 100);
      const notif = getExamNotificationById(notificationId);
      if (!notif) {
        res.status(404).json({ ok: false, error: 'Exam notification not found.' });
        return;
      }
      const result = reconcileRevaluationPaymentsForNotification(notificationId, actor.username);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to reconcile revaluation receipts.',
      });
    }
  });

  app.post('/api/revaluation/:notificationId/payments/attach', requireAuth, requireAddOrEdit, (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    try {
      const notificationId = safeTruncate(req.params.notificationId, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      const result = attachRevaluationFeeAllocation({
        notificationId,
        applicationId: safeTruncate(body.applicationId, 100),
        examFeeId: safeTruncate(body.examFeeId, 100),
        amount: body.amount !== undefined && body.amount !== null ? Number(body.amount) : undefined,
        reason: safeTruncate(body.reason, 250),
        actor,
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to attach revaluation fee receipt.';
      const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
      res.status(status).json({
        ok: false,
        error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, ''),
      });
    }
  });

  app.post('/api/revaluation/:notificationId/payments/unlink', requireAuth, requireAddOrEdit, (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    try {
      const notificationId = safeTruncate(req.params.notificationId, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      const result = unlinkRevaluationFeeAllocation({
        notificationId,
        allocationId: safeTruncate(body.allocationId, 100),
        reason: safeTruncate(body.reason, 250),
        actor,
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to unlink revaluation payment.';
      const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
      res.status(status).json({
        ok: false,
        error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, ''),
      });
    }
  });

  app.post('/api/revaluation/:notificationId/acknowledgements/issue', requireAuth, requireAddOrEdit, (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    try {
      const notificationId = safeTruncate(req.params.notificationId, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      const acknowledgement = issueRevaluationAcknowledgement({
        notificationId,
        applicationId: safeTruncate(body.applicationId, 100),
        replacesAckId: safeTruncate(body.replacesAckId, 100),
        reason: safeTruncate(body.reason, 250),
        actor,
        ipAddress: extractClientIp(req),
      });
      res.status(201).json({ ok: true, acknowledgement });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to issue revaluation acknowledgement.';
      const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
      res.status(status).json({
        ok: false,
        error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, ''),
      });
    }
  });

  app.post('/api/revaluation/:notificationId/acknowledgements/:ackId/void', requireAuth, requireAddOrEdit, (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    try {
      const notificationId = safeTruncate(req.params.notificationId, 100);
      const ackId = safeTruncate(req.params.ackId, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      const result = voidRevaluationAcknowledgement({
        notificationId,
        ackId,
        reason: safeTruncate(body.reason, 250),
        reissue: body.reissue === true,
        actor,
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to void revaluation acknowledgement.';
      const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
      res.status(status).json({
        ok: false,
        error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, ''),
      });
    }
  });

  app.post('/api/revaluation/:notificationId/acknowledgements/:ackId/hide', requireAuth, requireAddOrEdit, (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    try {
      const notificationId = safeTruncate(req.params.notificationId, 100);
      const ackId = safeTruncate(req.params.ackId, 100);
      const body = (req.body || {}) as Record<string, unknown>;
      const acknowledgement = hideRevaluationAcknowledgement({
        notificationId,
        ackId,
        reason: safeTruncate(body.reason, 250),
        actor,
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true, acknowledgement });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to hide revaluation acknowledgement.';
      const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
      res.status(status).json({
        ok: false,
        error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, ''),
      });
    }
  });
}

// ============================================================================
// Revaluation Engine (Rs 1000 / subject, results-release gated, strictly isolated)
// ============================================================================

export const REVALUATION_FEE_PER_SUBJECT = 1000;
export const REVALUATION_WINDOW_DAYS = 15;

function getTodayIsoIST(): string {
  try {
    const s = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  } catch {
    // fallback
  }
  return new Date().toISOString().slice(0, 10);
}

function addIsoDays(iso: string, deltaDays: number): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '';
  const ms = Date.parse(`${iso}T00:00:00Z`);
  if (Number.isNaN(ms)) return '';
  return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

function diffIsoDays(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso}T00:00:00Z`);
  const b = Date.parse(`${toIso}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

function formatIsoDdMmYyyy(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || '—';
  return `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}`;
}

const REVAL_MONTH_MATCH: Array<{ num: string; tokens: string[] }> = [
  { num: '01', tokens: ['january', 'jan'] },
  { num: '02', tokens: ['february', 'feb'] },
  { num: '03', tokens: ['march', 'mar'] },
  { num: '04', tokens: ['april', 'apr'] },
  { num: '05', tokens: ['may'] },
  { num: '06', tokens: ['june', 'jun'] },
  { num: '07', tokens: ['july', 'jul'] },
  { num: '08', tokens: ['august', 'aug'] },
  { num: '09', tokens: ['september', 'sept', 'sep'] },
  { num: '10', tokens: ['october', 'oct'] },
  { num: '11', tokens: ['november', 'nov'] },
  { num: '12', tokens: ['december', 'dec'] },
];

function extractYearAndMonthHints(sources: Array<string | undefined | null>, fallbackDate?: string): {
  year: string;
  monthNum: string;
  monthTokens: string[];
} {
  for (const raw of sources) {
    const text = String(raw || '').trim();
    if (!text) continue;
    const yearMatch = /\b(20\d{2})\b/.exec(text);
    const lower = text.toLowerCase();
    for (const entry of REVAL_MONTH_MATCH) {
      if (entry.tokens.some((tok) => new RegExp(`\\b${tok}\\b`, 'i').test(lower))) {
        return {
          year: yearMatch ? yearMatch[1] : '',
          monthNum: entry.num,
          monthTokens: entry.tokens,
        };
      }
    }
  }
  const iso = String(fallbackDate || '').trim();
  const isoM = /^(\d{4})-(\d{2})/.exec(iso);
  if (isoM) {
    const entry = REVAL_MONTH_MATCH.find((m) => m.num === isoM[2]);
    return {
      year: isoM[1],
      monthNum: isoM[2],
      monthTokens: entry ? entry.tokens : [],
    };
  }
  return { year: '', monthNum: '', monthTokens: [] };
}

function serializeRevaluationAckRow(row: Record<string, unknown>): RevaluationAcknowledgementRecord {
  const semesters = safeJsonParse<number[]>(row.semesters_json, [])
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
  const selectedPapers = safeJsonParse<RevaluationSelectedPaper[]>(row.selected_papers_json, []);
  const feePerSubject = Number(row.fee_per_subject) || REVALUATION_FEE_PER_SUBJECT;
  const semCounts = new Map<number, RevaluationSelectedPaper[]>();
  for (const p of selectedPapers) {
    const list = semCounts.get(Number(p.semester) || 0) || [];
    list.push(p);
    semCounts.set(Number(p.semester) || 0, list);
  }
  const semesterSummary: RevaluationSemesterSummaryItem[] = Array.from(semCounts.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([semester, papers]) => ({
      semester,
      papers,
      feeDue: papers.length * feePerSubject,
    }));

  return {
    id: String(row.id),
    acknowledgementNo: String(row.acknowledgement_no || ''),
    verificationToken: String(row.verification_token || ''),
    notificationId: String(row.notification_id || ''),
    applicationId: String(row.application_id || ''),
    studentId: String(row.student_id || ''),
    rollNo: redactAadhaarInString(String(row.roll_no || '')),
    semesters,
    selectedPapers,
    semesterSummary,
    feePerSubject,
    totalFeeDue: Number(row.total_fee_due) || 0,
    totalFeePaid: Number(row.total_fee_paid) || 0,
    receiptNos: safeJsonParse<string[]>(row.receipt_nos_json, []),
    transactionIds: safeJsonParse<string[]>(row.transaction_ids_json, []),
    issuedBy: String(row.issued_by || ''),
    issuedAt: String(row.issued_at || ''),
    status: String(row.status) === 'Voided' ? 'Voided' : 'Issued',
    voidedBy: String(row.voided_by || ''),
    voidedAt: String(row.voided_at || ''),
    voidReason: String(row.void_reason || ''),
    hiddenAt: row.hidden_at ? String(row.hidden_at) : null,
    hiddenBy: String(row.hidden_by || ''),
    hideReason: String(row.hide_reason || ''),
    replacesAckId: String(row.replaces_ack_id || ''),
    replacesAckNo: String(row.replaces_ack_no || ''),
  };
}

function generateRevaluationAckNumber(): string {
  const yr = new Date().getFullYear();
  const row = db
    .prepare('SELECT COUNT(*) AS cnt FROM revaluation_acknowledgements WHERE acknowledgement_no LIKE ?')
    .get(`RGIL/RV/${yr}/%`) as unknown as { cnt: number };
  const seq = String((Number(row?.cnt) || 0) + 1).padStart(4, '0');
  const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `RGIL/RV/${yr}/${seq}-${suffix}`;
}

export function evaluateNotificationResultsRelease(
  notif: ExamNotificationRecord,
  asOfDateIso: string = getTodayIsoIST(),
): {
  resultsReleased: boolean;
  acceptingApplications: boolean;
  releasedSemestersByProgramme: { LLB: number[]; BALLB: number[] };
  openSemestersByProgramme: { LLB: number[]; BALLB: number[] };
  semesterWindows: RevaluationSemesterWindowItem[];
  releaseReason: string;
} {
  const todayIso = normalizeResultDateIso(asOfDateIso) || getTodayIsoIST();
  const llbList = Array.from(
    new Set<number>([...notif.semestersByProgramme.LLB, ...notif.extraSupplementaryByProgramme.LLB]),
  )
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
  const ballbList = Array.from(
    new Set<number>([...notif.semestersByProgramme.BALLB, ...notif.extraSupplementaryByProgramme.BALLB]),
  )
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
  const llbTargets = new Set<number>(llbList);
  const ballbTargets = new Set<number>(ballbList);

  const buildAwaitingWindows = (): RevaluationSemesterWindowItem[] => {
    const out: RevaluationSemesterWindowItem[] = [];
    for (const sem of llbList) {
      out.push({
        courseKey: 'LLB',
        programmeLabel: 'LL.B. (3-Year)',
        semester: sem,
        releaseDate: '',
        revaluationStartDate: '',
        revaluationEndDate: '',
        windowStatus: 'Awaiting',
        daysRemaining: null,
        source: '',
      });
    }
    for (const sem of ballbList) {
      out.push({
        courseKey: 'BALLB',
        programmeLabel: 'B.A. LL.B. (5-Year)',
        semester: sem,
        releaseDate: '',
        revaluationStartDate: '',
        revaluationEndDate: '',
        windowStatus: 'Awaiting',
        daysRemaining: null,
        source: '',
      });
    }
    return out;
  };

  if (notif.status === 'draft') {
    return {
      resultsReleased: false,
      acceptingApplications: false,
      releasedSemestersByProgramme: { LLB: [], BALLB: [] },
      openSemestersByProgramme: { LLB: [], BALLB: [] },
      semesterWindows: buildAwaitingWindows(),
      releaseReason:
        'Notification is still in Draft status. Results cannot be released until the examination is published and conducted.',
    };
  }

  const examStart = normalizeResultDateIso(notif.examStartDate);
  const notifStart = normalizeResultDateIso(notif.startDate);
  const effectiveFloorDate = examStart || notifStart;

  // Never show Results Released before the Examination Start Date (or notification Start Date if Exam Start Date is unset)
  if (examStart && todayIso < examStart) {
    return {
      resultsReleased: false,
      acceptingApplications: false,
      releasedSemestersByProgramme: { LLB: [], BALLB: [] },
      openSemestersByProgramme: { LLB: [], BALLB: [] },
      semesterWindows: buildAwaitingWindows(),
      releaseReason: `Examination has not started yet (Exam Start Date: ${formatIsoDdMmYyyy(examStart)}). Revaluation opens for 15 days from each semester's result release date.`,
    };
  }
  if (!examStart && notifStart && todayIso < notifStart) {
    return {
      resultsReleased: false,
      acceptingApplications: false,
      releasedSemestersByProgramme: { LLB: [], BALLB: [] },
      openSemestersByProgramme: { LLB: [], BALLB: [] },
      semesterWindows: buildAwaitingWindows(),
      releaseReason: `Examination notification starts on ${formatIsoDdMmYyyy(notifStart)}. Results have not been released yet.`,
    };
  }

  const hints = extractYearAndMonthHints([notif.sessionLabel, notif.title], notif.examStartDate);

  // Track earliest valid post-exam release date & authoritative source per (courseKey, semester)
  const detected = new Map<
    string,
    { releaseDate: string; source: 'AKNU Portal Fetch' | 'Exam Timetable'; isManual: boolean }
  >();
  const recordDetection = (
    cKey: 'LLB' | 'BALLB',
    sem: number,
    dateIso: string,
    source: 'AKNU Portal Fetch' | 'Exam Timetable',
    isManual: boolean,
  ) => {
    if (!dateIso || dateIso > todayIso) return;
    if (effectiveFloorDate && dateIso < effectiveFloorDate) return;
    const key = `${cKey}|${sem}`;
    const prev = detected.get(key);
    if (!prev) {
      detected.set(key, { releaseDate: dateIso, source, isManual });
      return;
    }
    if (isManual && !prev.isManual) {
      detected.set(key, { releaseDate: dateIso, source, isManual: true });
      return;
    }
    if (isManual === prev.isManual && dateIso < prev.releaseDate) {
      detected.set(key, { releaseDate: dateIso, source, isManual });
    }
  };

  // 1. Check declared exam timetables strictly belonging to this examination and declared on/after effectiveFloorDate
  const schedRows = db
    .prepare(
      `SELECT notification_id, course, semester, first_exam_date, last_exam_date,
              result_declaration_date, result_date_source, academic_year, notes
       FROM exam_schedules
       WHERE status = 'Results Declared' OR TRIM(result_declaration_date) != ''`,
    )
    .all() as unknown as Array<{
    notification_id: string;
    course: string;
    semester: number;
    first_exam_date: string;
    last_exam_date: string;
    result_declaration_date: string;
    result_date_source: string;
    academic_year: string;
    notes: string;
  }>;

  for (const s of schedRows) {
    const cKey = courseKeyOf(String(s.course || ''));
    const sem = Number(s.semester) || 0;
    if (cKey === 'LLB' && !llbTargets.has(sem)) continue;
    if (cKey === 'BALLB' && !ballbTargets.has(sem)) continue;
    if (cKey !== 'LLB' && cKey !== 'BALLB') continue;

    const declDate = normalizeResultDateIso(s.result_declaration_date);
    if (!declDate || declDate > todayIso) continue;
    if (effectiveFloorDate && declDate < effectiveFloorDate) continue;

    const sNotifId = String(s.notification_id || '').trim();
    const sFirst = normalizeResultDateIso(s.first_exam_date);
    const sLast = normalizeResultDateIso(s.last_exam_date);
    const schedText = `${s.first_exam_date} ${s.last_exam_date} ${s.academic_year} ${s.notes}`.toLowerCase();

    let matchesExam = false;
    if (sNotifId) {
      matchesExam = sNotifId === notif.id;
    } else if (examStart) {
      const winMin = addIsoDays(examStart, -10);
      const winMax = addIsoDays(examStart, 75);
      const lastMin = addIsoDays(examStart, -2);
      const firstOk = Boolean(sFirst && winMin && winMax && sFirst >= winMin && sFirst <= winMax);
      const lastOk = !sLast || (Boolean(lastMin) && sLast >= lastMin);
      matchesExam = firstOk && lastOk;
    } else {
      const startFloor = notifStart ? addIsoDays(notifStart, -10) : '';
      const notOlder = !sFirst || !startFloor || sFirst >= startFloor;
      if (notOlder && hints.year) {
        const hasYear = schedText.includes(hints.year);
        const hasMonth =
          hints.monthTokens.length === 0 ||
          hints.monthTokens.some((tok) => schedText.includes(tok)) ||
          (Boolean(hints.monthNum) &&
            (String(s.first_exam_date || '').includes(`-${hints.monthNum}-`) ||
              String(s.last_exam_date || '').includes(`-${hints.monthNum}-`)));
        matchesExam = hasYear && hasMonth;
      } else if (!hints.year) {
        matchesExam = notOlder;
      }
    }

    if (matchesExam) {
      const isAuto = String(s.result_date_source || '').trim() === 'auto-detected';
      recordDetection(
        cKey,
        sem,
        declDate,
        isAuto ? 'AKNU Portal Fetch' : 'Exam Timetable',
        !isAuto,
      );
    }
  }

  // 2. Check fetched AKNU / saved results having an exact post-exam publish date (resultDate or ISO clearedDate)
  const regStudentIdsRows = db
    .prepare(
      `SELECT DISTINCT student_id FROM exam_registrations
       WHERE notification_id = ? AND status != 'Withdrawn'`,
    )
    .all(notif.id) as unknown as Array<{ student_id: string }>;
  const regStuIds = new Set(regStudentIdsRows.map((r) => String(r.student_id)));

  const resRows = db
    .prepare(
      `SELECT r.student_id, r.semester, r.data_json, st.course, st.reg_no
       FROM results r
       INNER JOIN students st ON st.id = r.student_id
       WHERE st.deleted = 0`,
    )
    .all() as unknown as Array<{
    student_id: string;
    semester: number;
    data_json: string;
    course: string;
    reg_no: string;
  }>;

  for (const r of resRows) {
    const cKey = courseKeyOf(String(r.course || ''), String(r.reg_no || ''));
    const sem = Number(r.semester) || 0;
    if (cKey === 'LLB' && !llbTargets.has(sem)) continue;
    if (cKey === 'BALLB' && !ballbTargets.has(sem)) continue;
    if (cKey !== 'LLB' && cKey !== 'BALLB') continue;

    const parsedData = safeJsonParse<{
      session?: string;
      clearedDate?: string;
      resultDate?: string;
    }>(r.data_json, {});
    const sessLower = String(parsedData.session || '').toLowerCase();
    const resDate =
      normalizeResultDateIso(parsedData.resultDate) || normalizeResultDateIso(parsedData.clearedDate);

    // Must have an actual calendar release date on or after exam/notification start date and <= today
    if (!resDate || resDate > todayIso) continue;
    if (effectiveFloorDate && resDate < effectiveFloorDate) continue;

    if (notif.reference.startsWith('AUTO-RV|')) {
      if (sessLower && hints.year) {
        const hasSessionMatch =
          sessLower.includes(hints.year) &&
          (hints.monthTokens.length === 0 || hints.monthTokens.some((tok) => sessLower.includes(tok)));
        if (!hasSessionMatch) continue;
      }
    } else if (regStuIds.size > 0 && !regStuIds.has(String(r.student_id))) {
      const hasSessionMatch =
        Boolean(hints.year) &&
        sessLower.includes(hints.year) &&
        (hints.monthTokens.length === 0 || hints.monthTokens.some((tok) => sessLower.includes(tok)));
      if (!hasSessionMatch) continue;
    }

    recordDetection(cKey, sem, resDate, 'AKNU Portal Fetch', false);
  }

  const semesterWindows: RevaluationSemesterWindowItem[] = [];
  const releasedLLB: number[] = [];
  const releasedBALLB: number[] = [];
  const openLLB: number[] = [];
  const openBALLB: number[] = [];
  const openSummaries: string[] = [];
  const expiredSummaries: string[] = [];

  const appendTargetWindow = (cKey: 'LLB' | 'BALLB', sem: number) => {
    const prog = cKey === 'BALLB' ? 'B.A. LL.B. (5-Year)' : 'LL.B. (3-Year)';
    const det = detected.get(`${cKey}|${sem}`);
    if (!det) {
      semesterWindows.push({
        courseKey: cKey,
        programmeLabel: prog,
        semester: sem,
        releaseDate: '',
        revaluationStartDate: '',
        revaluationEndDate: '',
        windowStatus: 'Awaiting',
        daysRemaining: null,
        source: '',
      });
      return;
    }

    const releaseDate = det.releaseDate;
    const endDate = addIsoDays(releaseDate, REVALUATION_WINDOW_DAYS);
    const daysRemaining = diffIsoDays(todayIso, endDate);
    const windowStatus: 'Open' | 'Expired' = daysRemaining >= 0 ? 'Open' : 'Expired';

    if (cKey === 'LLB') {
      releasedLLB.push(sem);
      if (windowStatus === 'Open') openLLB.push(sem);
    } else {
      releasedBALLB.push(sem);
      if (windowStatus === 'Open') openBALLB.push(sem);
    }

    semesterWindows.push({
      courseKey: cKey,
      programmeLabel: prog,
      semester: sem,
      releaseDate,
      revaluationStartDate: releaseDate,
      revaluationEndDate: endDate,
      windowStatus,
      daysRemaining,
      source: det.source,
    });

    if (windowStatus === 'Open') {
      openSummaries.push(
        `${cKey} Sem ${sem}: Released ${formatIsoDdMmYyyy(releaseDate)} (${daysRemaining}d left until ${formatIsoDdMmYyyy(endDate)}, ${det.source})`,
      );
    } else {
      expiredSummaries.push(
        `${cKey} Sem ${sem}: Released ${formatIsoDdMmYyyy(releaseDate)}, 15-day window closed ${formatIsoDdMmYyyy(endDate)}`,
      );
    }
  };

  for (const sem of llbList) appendTargetWindow('LLB', sem);
  for (const sem of ballbList) appendTargetWindow('BALLB', sem);

  const resultsReleased = releasedLLB.length > 0 || releasedBALLB.length > 0;
  const acceptingApplications = openLLB.length > 0 || openBALLB.length > 0;

  let releaseReason =
    'Results have not yet been released for the semesters and session of this examination.';
  if (acceptingApplications) {
    releaseReason = [...openSummaries, ...expiredSummaries].join('; ');
  } else if (resultsReleased) {
    releaseReason = `15-day revaluation window closed — ${expiredSummaries.join('; ')}`;
  }

  return {
    resultsReleased,
    acceptingApplications,
    releasedSemestersByProgramme: {
      LLB: releasedLLB,
      BALLB: releasedBALLB,
    },
    openSemestersByProgramme: {
      LLB: openLLB,
      BALLB: openBALLB,
    },
    semesterWindows,
    releaseReason,
  };
}

export function getRevaluationExamEligibilityList(): RevaluationExamEligibilityItem[] {
  const notifications = getAllExamNotifications('active');
  return notifications.map((notif) => {
    const rel = evaluateNotificationResultsRelease(notif);
    const appCounts = db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(CASE WHEN status IN ('Paid', 'Acknowledged') THEN 1 ELSE 0 END), 0) AS paid_cnt
         FROM revaluation_applications
         WHERE notification_id = ? AND status != 'Withdrawn'`,
      )
      .get(notif.id) as unknown as { cnt: number; paid_cnt: number };
    return {
      notification: notif,
      resultsReleased: rel.resultsReleased,
      acceptingApplications: rel.acceptingApplications,
      releaseReason: rel.releaseReason,
      releasedSemestersByProgramme: rel.releasedSemestersByProgramme,
      openSemestersByProgramme: rel.openSemestersByProgramme,
      semesterWindows: rel.semesterWindows,
      applicationsCount: Number(appCounts?.cnt) || 0,
      paidOrAckCount: Number(appCounts?.paid_cnt) || 0,
    };
  });
}

export interface AutoRevalResultEntry {
  courseKey: 'LLB' | 'BALLB';
  semester: number;
  sessionLabel: string;
  resultDate: string;
}

const AUTO_RV_MONTH_SHORT = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

function deriveSessionLabelFromIso(iso: string): string {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(iso);
  if (!m) return 'Recent Results';
  const idx = Number(m[2]) - 1;
  const mon = AUTO_RV_MONTH_SHORT[idx] || m[2];
  return `${mon} ${m[1]}`;
}

export function ensureAutoRevaluationFromResults(params?: {
  entries?: AutoRevalResultEntry[];
  lookbackDays?: number;
  asOfDateIso?: string;
  actorUsername?: string;
}): { created: number; updated: number; notificationIds: string[] } {
  const todayIso = normalizeResultDateIso(params?.asOfDateIso) || getTodayIsoIST();
  const lookbackDays = Math.max(REVALUATION_WINDOW_DAYS, Math.min(90, Number(params?.lookbackDays ?? 30) || 30));
  const minRecentIso = addIsoDays(todayIso, -lookbackDays);
  const actorUsername = safeTruncate(params?.actorUsername || 'system', 80) || 'system';

  const rawEntries: AutoRevalResultEntry[] = [];
  if (Array.isArray(params?.entries)) {
    for (const e of params.entries) {
      const iso = normalizeResultDateIso(e.resultDate);
      if (!iso || iso > todayIso || (minRecentIso && iso < minRecentIso)) continue;
      if ((e.courseKey !== 'LLB' && e.courseKey !== 'BALLB') || !Number.isInteger(e.semester) || e.semester < 1) {
        continue;
      }
      rawEntries.push({
        courseKey: e.courseKey,
        semester: e.semester,
        sessionLabel: safeTruncate(e.sessionLabel, 60) || deriveSessionLabelFromIso(iso),
        resultDate: iso,
      });
    }
  } else {
    const resRows = db
      .prepare(
        `SELECT r.semester, r.data_json, st.course, st.reg_no
         FROM results r
         INNER JOIN students st ON st.id = r.student_id
         WHERE st.deleted = 0`,
      )
      .all() as unknown as Array<{
      semester: number;
      data_json: string;
      course: string;
      reg_no: string;
    }>;
    for (const r of resRows) {
      const cKey = courseKeyOf(String(r.course || ''), String(r.reg_no || ''));
      const sem = Number(r.semester) || 0;
      if ((cKey !== 'LLB' && cKey !== 'BALLB') || sem < 1) continue;
      const parsedData = safeJsonParse<{
        session?: string;
        clearedDate?: string;
        resultDate?: string;
      }>(r.data_json, {});
      const iso =
        normalizeResultDateIso(parsedData.resultDate) || normalizeResultDateIso(parsedData.clearedDate);
      if (!iso || iso > todayIso || (minRecentIso && iso < minRecentIso)) continue;
      rawEntries.push({
        courseKey: cKey,
        semester: sem,
        sessionLabel: safeTruncate(parsedData.session, 60) || deriveSessionLabelFromIso(iso),
        resultDate: iso,
      });
    }
  }

  if (rawEntries.length === 0) {
    return { created: 0, updated: 0, notificationIds: [] };
  }

  // Deduplicate by (sessionKey, courseKey, semester) keeping earliest release date
  const dedup = new Map<string, AutoRevalResultEntry>();
  for (const e of rawEntries) {
    const sKey = normKey(e.sessionLabel) || e.resultDate;
    const key = `${sKey}|${e.courseKey}|${e.semester}`;
    const prev = dedup.get(key);
    if (!prev || e.resultDate < prev.resultDate) {
      dedup.set(key, e);
    }
  }

  const allNotifs = getAllExamNotifications('active').filter((n) => n.status !== 'draft');
  const isCoveredByRegularNotification = (e: AutoRevalResultEntry): boolean => {
    return allNotifs.some((n) => {
      if (n.reference.startsWith('AUTO-RV|')) return false;
      const sems = e.courseKey === 'LLB'
        ? [...n.semestersByProgramme.LLB, ...n.extraSupplementaryByProgramme.LLB]
        : [...n.semestersByProgramme.BALLB, ...n.extraSupplementaryByProgramme.BALLB];
      if (!sems.includes(e.semester)) return false;
      const floor = normalizeResultDateIso(n.examStartDate) || normalizeResultDateIso(n.startDate);
      if (!floor || e.resultDate < floor) return false;
      const ceil = addIsoDays(floor, 150);
      return !ceil || e.resultDate <= ceil;
    });
  };

  // Group uncovered entries by sessionKey
  const bySession = new Map<
    string,
    { sessionLabel: string; earliestDate: string; llb: Set<number>; ballb: Set<number> }
  >();
  for (const e of dedup.values()) {
    if (isCoveredByRegularNotification(e)) continue;
    const sKey = normKey(e.sessionLabel) || e.resultDate;
    let bucket = bySession.get(sKey);
    if (!bucket) {
      bucket = {
        sessionLabel: e.sessionLabel,
        earliestDate: e.resultDate,
        llb: new Set<number>(),
        ballb: new Set<number>(),
      };
      bySession.set(sKey, bucket);
    }
    if (e.resultDate < bucket.earliestDate) {
      bucket.earliestDate = e.resultDate;
    }
    if (e.courseKey === 'LLB') bucket.llb.add(e.semester);
    else bucket.ballb.add(e.semester);
  }

  if (bySession.size === 0) {
    return { created: 0, updated: 0, notificationIds: [] };
  }

  const formatAutoTitle = (sessionLabel: string, llb: number[], ballb: number[]): string => {
    const parts: string[] = [];
    if (llb.length > 0) parts.push(`LL.B. S${llb.join(', S')}`);
    if (ballb.length > 0) parts.push(`B.A. LL.B. S${ballb.join(', S')}`);
    return `AKNU Revaluation — ${sessionLabel} (${parts.join(' · ')}) [Auto-Detected]`;
  };

  let created = 0;
  let updated = 0;
  const touchedIds: string[] = [];
  const nowIso = new Date().toISOString();

  runInTransaction(() => {
    for (const [sKey, bucket] of bySession.entries()) {
      const refCode = `AUTO-RV|${sKey}`;
      const existing = allNotifs.find((n) => n.reference === refCode);
      const nextLlb = Array.from(
        new Set<number>([...(existing?.semestersByProgramme.LLB || []), ...bucket.llb]),
      )
        .filter((s) => s >= 1 && s <= 6)
        .sort((a, b) => a - b);
      const nextBallb = Array.from(
        new Set<number>([...(existing?.semestersByProgramme.BALLB || []), ...bucket.ballb]),
      )
        .filter((s) => s >= 1 && s <= 10)
        .sort((a, b) => a - b);
      if (nextLlb.length === 0 && nextBallb.length === 0) continue;

      const title = formatAutoTitle(bucket.sessionLabel, nextLlb, nextBallb);

      if (existing) {
        const existingFloor = normalizeResultDateIso(existing.examStartDate) || normalizeResultDateIso(existing.startDate);
        const nextFloor =
          !existingFloor || (bucket.earliestDate < existingFloor && diffIsoDays(bucket.earliestDate, existingFloor) <= 60)
            ? bucket.earliestDate
            : existingFloor;
        const semsChanged =
          JSON.stringify(nextLlb) !== JSON.stringify(existing.semestersByProgramme.LLB) ||
          JSON.stringify(nextBallb) !== JSON.stringify(existing.semestersByProgramme.BALLB) ||
          nextFloor !== existingFloor;
        if (semsChanged) {
          db.prepare(
            `UPDATE exam_notifications
             SET title = ?,
                 semesters_by_programme_json = ?,
                 exam_start_date = ?,
                 start_date = ?,
                 apply_from = ?,
                 updated_at = ?
             WHERE id = ?`,
          ).run(
            title,
            JSON.stringify({ LLB: nextLlb, BALLB: nextBallb }),
            nextFloor,
            nextFloor,
            nextFloor,
            nowIso,
            existing.id,
          );
          updated += 1;
        }
        touchedIds.push(existing.id);
      } else {
        const newId = `notif_rv_${crypto.randomUUID()}`;
        db.prepare(
          `INSERT INTO exam_notifications (
            id, reference_no, title, session_label,
            semesters_by_programme_json, extra_supplementary_json, optional_papers_by_target_json,
            max_arrear_years, max_arrear_attempts,
            apply_from, start_date, last_date_no_fine, last_date_with_fine, exam_start_date,
            status, batches_advanced_at, file_path, source_file_name, source_mime_type, source_file_size,
            source_file_sha256, source_document_id, university_fee_schedule_json, last_chance_rules_json,
            created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, '{"LLB":[],"BALLB":[]}', '{}', 0, 0, ?, ?, '', '', ?, 'closed', '', '', '', '', 0, '', '', 'null', '[]', ?, ?, ?)`,
        ).run(
          newId,
          refCode,
          title,
          bucket.sessionLabel,
          JSON.stringify({ LLB: nextLlb, BALLB: nextBallb }),
          bucket.earliestDate,
          bucket.earliestDate,
          bucket.earliestDate,
          actorUsername,
          nowIso,
          nowIso,
        );
        created += 1;
        touchedIds.push(newId);
      }
    }
  });

  for (const nid of touchedIds) {
    try {
      reconcileRevaluationPaymentsForNotification(nid, actorUsername);
    } catch {
      // non-fatal
    }
  }
  if (created > 0 || updated > 0) {
    try {
      refreshExamFeeClassifications();
    } catch {
      // non-fatal
    }
  }

  return { created, updated, notificationIds: touchedIds };
}

export function recalculateRevaluationApplicationFromAllocations(
  applicationId: string,
  nowIso: string = new Date().toISOString(),
): { feePaid: number; status: RevaluationApplicationStatus } | null {
  const appRow = db
    .prepare('SELECT id, fee_due, status FROM revaluation_applications WHERE id = ?')
    .get(applicationId) as unknown as { id: string; fee_due: number; status: string } | undefined;
  if (!appRow) return null;

  const paidRow = db
    .prepare(
      `SELECT COALESCE(SUM(rpa.allocated_amount), 0) AS paid
       FROM revaluation_payment_allocations rpa
       INNER JOIN exam_fees ef ON ef.id = rpa.exam_fee_id
       WHERE rpa.application_id = ?
         AND rpa.status = 'active'
         AND ef.deleted_at IS NULL
         AND ef.fee_type = 'Revaluation'
         AND COALESCE(ef.classification, '') != 'Ignored'`,
    )
    .get(applicationId) as unknown as { paid: number };

  const activeAck = db
    .prepare(
      `SELECT id, acknowledgement_no, verification_token, issued_by, issued_at
       FROM revaluation_acknowledgements
       WHERE application_id = ? AND status = 'Issued'
       ORDER BY issued_at DESC
       LIMIT 1`,
    )
    .get(applicationId) as unknown as
    | {
        id: string;
        acknowledgement_no: string;
        verification_token: string;
        issued_by: string;
        issued_at: string;
      }
    | undefined;

  const feePaid = Number((Number(paidRow?.paid) || 0).toFixed(2));
  const feeDue = Number(appRow.fee_due) || 0;

  let nextStatus: RevaluationApplicationStatus =
    String(appRow.status) === 'Withdrawn'
      ? 'Withdrawn'
      : activeAck
        ? 'Acknowledged'
        : feeDue > 0 && feePaid >= feeDue - 0.009
          ? 'Paid'
          : 'Applied';

  db.prepare(
    `UPDATE revaluation_applications
     SET fee_paid = ?,
         status = ?,
         acknowledgement_no = ?,
         verification_token = ?,
         issued_by = ?,
         issued_at = ?,
         updated_at = ?
     WHERE id = ?`,
  ).run(
    feePaid,
    nextStatus,
    activeAck?.acknowledgement_no || '',
    activeAck?.verification_token || '',
    activeAck?.issued_by || '',
    activeAck?.issued_at || '',
    nowIso,
    applicationId,
  );

  return { feePaid, status: nextStatus };
}

function isReceiptDateWithinSemesterWindows(
  receiptDateRaw: string,
  courseKey: 'LLB' | 'BALLB' | null,
  semesters: number[],
  windowMap: Map<string, RevaluationSemesterWindowItem>,
): boolean {
  const rDate = normalizeResultDateIso(receiptDateRaw);
  if (!rDate || !courseKey || semesters.length === 0) return false;
  for (const sem of semesters) {
    const win = windowMap.get(`${courseKey}|${sem}`);
    if (!win || !win.releaseDate || !win.revaluationEndDate) return false;
    if (rDate < win.releaseDate || rDate > win.revaluationEndDate) return false;
  }
  return true;
}

export function reconcileRevaluationPaymentsForNotification(
  notificationId: string,
  actorUsername: string,
): { matchedCount: number; allocatedTotal: number } {
  const notif = getExamNotificationById(notificationId);
  if (!notif) return { matchedCount: 0, allocatedTotal: 0 };

  const rel = evaluateNotificationResultsRelease(notif);
  if (!rel.resultsReleased) {
    return { matchedCount: 0, allocatedTotal: 0 };
  }
  const windowMap = new Map<string, RevaluationSemesterWindowItem>();
  for (const w of rel.semesterWindows) {
    windowMap.set(`${w.courseKey}|${w.semester}`, w);
  }

  const apps = db
    .prepare(
      `SELECT id, student_id, roll_no, course, semesters_json, fee_due, fee_paid, status
       FROM revaluation_applications
       WHERE notification_id = ? AND status IN ('Applied', 'Paid')`,
    )
    .all(notificationId) as unknown as Array<{
    id: string;
    student_id: string;
    roll_no: string;
    course: string;
    semesters_json: string;
    fee_due: number;
    fee_paid: number;
    status: string;
  }>;
  if (apps.length === 0) return { matchedCount: 0, allocatedTotal: 0 };

  const appByStudentId = new Map<string, (typeof apps)[number]>();
  const appByRoll = new Map<string, (typeof apps)[number]>();
  for (const a of apps) {
    appByStudentId.set(String(a.student_id), a);
    const cr = cleanRollMatch(a.roll_no);
    if (cr) appByRoll.set(cr, a);
  }

  // Track already used Revaluation allocations across ALL notifications
  const usedRows = db
    .prepare(
      `SELECT rpa.exam_fee_id, COALESCE(SUM(rpa.allocated_amount), 0) AS used
       FROM revaluation_payment_allocations rpa
       INNER JOIN exam_fees ef ON ef.id = rpa.exam_fee_id
       INNER JOIN exam_notifications en ON en.id = rpa.notification_id
       WHERE rpa.status = 'active' AND ef.deleted_at IS NULL AND en.deleted_at IS NULL
       GROUP BY rpa.exam_fee_id`,
    )
    .all() as unknown as Array<{ exam_fee_id: string; used: number }>;
  const usedByFee = new Map<string, number>();
  for (const u of usedRows) {
    usedByFee.set(String(u.exam_fee_id), Number(u.used) || 0);
  }

  // Check manual unlinks for this notification so auto-match does not undo intentional unlinks
  const unlinkedRows = db
    .prepare(
      `SELECT exam_fee_id, application_id
       FROM revaluation_payment_allocations
       WHERE notification_id = ? AND status = 'unlinked'`,
    )
    .all(notificationId) as unknown as Array<{ exam_fee_id: string; application_id: string }>;
  const manualUnlinkedPairs = new Set(
    unlinkedRows.map((u) => `${String(u.exam_fee_id)}|${String(u.application_id)}`),
  );

  // Also load current paid per application
  const appPaidRows = db
    .prepare(
      `SELECT rpa.application_id, COALESCE(SUM(rpa.allocated_amount), 0) AS paid
       FROM revaluation_payment_allocations rpa
       INNER JOIN exam_fees ef ON ef.id = rpa.exam_fee_id
       WHERE rpa.notification_id = ? AND rpa.status = 'active' AND ef.deleted_at IS NULL
       GROUP BY rpa.application_id`,
    )
    .all(notificationId) as unknown as Array<{ application_id: string; paid: number }>;
  const paidByApp = new Map<string, number>();
  for (const p of appPaidRows) {
    paidByApp.set(String(p.application_id), Number(p.paid) || 0);
  }

  const revalFees = db
    .prepare(
      `SELECT id, receipt_no, receipt_date, amount, matched_student_id, roll_no
       FROM exam_fees
       WHERE deleted_at IS NULL
         AND fee_type = 'Revaluation'
         AND COALESCE(classification, '') != 'Ignored'
       ORDER BY receipt_date ASC, created_at ASC, id ASC`,
    )
    .all() as unknown as Array<{
    id: string;
    receipt_no: string;
    receipt_date: string;
    amount: number;
    matched_student_id: string;
    roll_no: string;
  }>;

  const touchedFeeIds: string[] = [];
  const touchedAppIds = new Set<string>();
  let matchedCount = 0;
  let allocatedTotal = 0;
  const nowIso = new Date().toISOString();

  runInTransaction(() => {
    const insAlloc = db.prepare(
      `INSERT INTO revaluation_payment_allocations (
        id, exam_fee_id, application_id, notification_id, student_id,
        allocated_amount, match_mode, allocated_by, notes, status,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'auto', ?, 'Auto-matched Revaluation Fee', 'active', ?, ?)`,
    );
    const updAlloc = db.prepare(
      `UPDATE revaluation_payment_allocations
       SET allocated_amount = ROUND(allocated_amount + ?, 2), updated_at = ?
       WHERE id = ? AND status = 'active'`,
    );

    for (const fee of revalFees) {
      const feeId = String(fee.id);
      const appTarget =
        (fee.matched_student_id ? appByStudentId.get(String(fee.matched_student_id)) : undefined) ||
        appByRoll.get(cleanRollMatch(fee.roll_no));
      if (!appTarget) continue;

      // Enforce exact 15-day rule: receipt date must be within [releaseDate, releaseDate + 15 days] for this student's semester(s)
      const cKey = courseKeyOf(String(appTarget.course || ''), String(appTarget.roll_no || ''));
      const appSems = safeJsonParse<number[]>(appTarget.semesters_json, [])
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0);
      if (
        !isReceiptDateWithinSemesterWindows(
          String(fee.receipt_date || ''),
          cKey === 'BALLB' ? 'BALLB' : cKey === 'LLB' ? 'LLB' : null,
          appSems,
          windowMap,
        )
      ) {
        continue;
      }

      if (manualUnlinkedPairs.has(`${feeId}|${appTarget.id}`)) continue;

      const totalAmt = Number(fee.amount) || 0;
      const usedAmt = usedByFee.get(feeId) || 0;
      const avail = Math.max(0, Number((totalAmt - usedAmt).toFixed(2)));
      if (avail <= 0.009) continue;

      const currentPaid = paidByApp.get(appTarget.id) || 0;
      const need = Math.max(0, Number(((Number(appTarget.fee_due) || 0) - currentPaid).toFixed(2)));
      if (need <= 0.009) continue;

      const grant = Math.min(avail, need);
      const existingPair = db
        .prepare(
          `SELECT id FROM revaluation_payment_allocations
           WHERE exam_fee_id = ? AND application_id = ? AND status = 'active'
           LIMIT 1`,
        )
        .get(feeId, appTarget.id) as unknown as { id: string } | undefined;

      if (existingPair) {
        updAlloc.run(grant, nowIso, existingPair.id);
      } else {
        insAlloc.run(
          `rvalloc_${crypto.randomUUID()}`,
          feeId,
          appTarget.id,
          notificationId,
          appTarget.student_id,
          grant,
          actorUsername,
          nowIso,
          nowIso,
        );
      }

      usedByFee.set(feeId, Number((usedAmt + grant).toFixed(2)));
      paidByApp.set(appTarget.id, Number((currentPaid + grant).toFixed(2)));
      touchedFeeIds.push(feeId);
      touchedAppIds.add(appTarget.id);
      matchedCount += 1;
      allocatedTotal = Number((allocatedTotal + grant).toFixed(2));
    }

    for (const appId of touchedAppIds) {
      recalculateRevaluationApplicationFromAllocations(appId, nowIso);
    }
  });

  if (touchedFeeIds.length > 0) {
    refreshExamFeeClassifications(touchedFeeIds);
  }
  return { matchedCount, allocatedTotal };
}

export function reconcileRevaluationPaymentsForPush(params: {
  feeIds: string[];
  matchedStudentIds: string[];
  actorUsername: string;
}): number {
  const uniqueStudents = Array.from(new Set(params.matchedStudentIds.filter(Boolean)));
  const uniqueFees = Array.from(new Set(params.feeIds.filter(Boolean)));
  if (uniqueStudents.length === 0 && uniqueFees.length === 0) return 0;

  const notifRows =
    uniqueStudents.length > 0
      ? (db
          .prepare(
            `SELECT DISTINCT ra.notification_id
             FROM revaluation_applications ra
             INNER JOIN exam_notifications en ON en.id = ra.notification_id
             WHERE en.deleted_at IS NULL
               AND ra.status IN ('Applied', 'Paid')
               AND ra.student_id IN (${uniqueStudents.map(() => '?').join(', ')})
             ORDER BY en.created_at DESC`,
          )
          .all(...uniqueStudents) as unknown as Array<{ notification_id: string }>)
      : (db
          .prepare(
            `SELECT DISTINCT ra.notification_id
             FROM revaluation_applications ra
             INNER JOIN exam_notifications en ON en.id = ra.notification_id
             WHERE en.deleted_at IS NULL
               AND ra.status IN ('Applied', 'Paid')
             ORDER BY en.created_at DESC`,
          )
          .all() as unknown as Array<{ notification_id: string }>);

  let touchedNotifs = 0;
  for (const nr of notifRows) {
    const res = reconcileRevaluationPaymentsForNotification(nr.notification_id, params.actorUsername);
    if (res.matchedCount > 0) touchedNotifs += 1;
  }
  if (uniqueFees.length > 0) {
    refreshExamFeeClassifications(uniqueFees);
  }
  return touchedNotifs;
}

export function upsertRevaluationApplication(params: {
  notificationId: string;
  studentId?: string;
  rollNo?: string;
  selectedPapers: Array<{ semester: number; paperCode: string; paperName?: string }>;
  notes?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): RevaluationApplicationRecord {
  const notif = getExamNotificationById(params.notificationId);
  if (!notif) {
    throw new Error('NOT_FOUND: Exam notification not found.');
  }

  const releaseCheck = evaluateNotificationResultsRelease(notif);
  if (!releaseCheck.resultsReleased) {
    throw new Error(
      'BAD_REQUEST: Revaluation is available only after examination results are released for this exam.',
    );
  }

  let studentRow: { id: string; reg_no: string; course: string; batch: string; data_json: string } | undefined;
  if (params.studentId) {
    studentRow = db
      .prepare('SELECT id, reg_no, course, batch, data_json FROM students WHERE id = ? AND deleted = 0')
      .get(params.studentId) as unknown as typeof studentRow;
  } else if (params.rollNo) {
    const clean = cleanRollMatch(params.rollNo);
    const allStu = db
      .prepare('SELECT id, reg_no, course, batch, data_json FROM students WHERE deleted = 0')
      .all() as unknown as Array<NonNullable<typeof studentRow>>;
    studentRow = allStu.find((s) => cleanRollMatch(s.reg_no) === clean);
  }
  if (!studentRow) {
    throw new Error('NOT_FOUND: Student record not found.');
  }

  const stuCourse = studentRow.course;
  const cKey = courseKeyOf(stuCourse, studentRow.reg_no);
  const releasedSemsForCourse = new Set<number>(
    cKey === 'BALLB'
      ? releaseCheck.releasedSemestersByProgramme.BALLB
      : cKey === 'LLB'
        ? releaseCheck.releasedSemestersByProgramme.LLB
        : [],
  );

  if (params.selectedPapers.length === 0) {
    throw new Error('BAD_REQUEST: Select at least one subject for revaluation.');
  }

  const windowMap = new Map<string, RevaluationSemesterWindowItem>();
  for (const w of releaseCheck.semesterWindows) {
    windowMap.set(`${w.courseKey}|${w.semester}`, w);
  }

  const catalogByCode = new Map<string, PaperCatalogRecord>();
  for (const cp of getAllPaperCatalog()) {
    catalogByCode.set(cp.paperCode.toUpperCase(), cp);
  }

  const rawResultRows = db
    .prepare('SELECT semester, paper_code, status, data_json FROM results WHERE student_id = ?')
    .all(studentRow.id) as unknown as Array<{
    semester: number;
    paper_code: string;
    status: string;
    data_json: string;
  }>;
  const resultRows = rawResultRows.map((rr) => {
    const parsed = safeJsonParse<{ subject?: string; grade?: string; totalMarks?: number; status?: string }>(
      rr.data_json,
      {},
    );
    return {
      semester: Number(rr.semester) || 0,
      paper_code: String(rr.paper_code || ''),
      subject: String(parsed.subject || ''),
      grade: String(parsed.grade || ''),
      total_marks: Number(parsed.totalMarks || 0),
      status: String(parsed.status || rr.status || ''),
    };
  });
  const resultByCode = new Map<string, (typeof resultRows)[number]>();
  for (const rr of resultRows) {
    resultByCode.set(String(rr.paper_code || '').toUpperCase(), rr);
  }

  const courseKeyNorm = cKey === 'BALLB' ? 'BALLB' : cKey === 'LLB' ? 'LLB' : '';
  const deduped = new Map<string, RevaluationSelectedPaper>();
  for (const raw of params.selectedPapers) {
    const sem = Number(raw.semester);
    if (!releasedSemsForCourse.has(sem)) {
      throw new Error(
        `BAD_REQUEST: Results are not yet released for ${stuCourse} Semester ${sem} in this examination.`,
      );
    }
    const semWin = courseKeyNorm ? windowMap.get(`${courseKeyNorm}|${sem}`) : undefined;
    if (semWin && semWin.windowStatus === 'Expired') {
      throw new Error(
        `BAD_REQUEST: The 15-day revaluation window for ${stuCourse} Semester ${sem} closed on ${formatIsoDdMmYyyy(semWin.revaluationEndDate)} (results released on ${formatIsoDdMmYyyy(semWin.releaseDate)}).`,
      );
    }
    const code = String(raw.paperCode || '').trim().toUpperCase();
    if (!code) continue;
    const cat = catalogByCode.get(code);
    const resMatch = resultByCode.get(code);
    const paperName =
      String(raw.paperName || '').trim() ||
      cat?.paperName ||
      resMatch?.subject ||
      code;
    deduped.set(`${sem}|${code}`, {
      semester: sem,
      paperCode: code,
      paperName,
      grade: resMatch?.grade,
      totalMarks: resMatch ? Number(resMatch.total_marks) : undefined,
      status: resMatch?.status,
    });
  }

  const normalizedPapers = Array.from(deduped.values()).sort((a, b) => {
    if (a.semester !== b.semester) return a.semester - b.semester;
    const ordA = catalogByCode.get(a.paperCode)?.paperOrder ?? 50;
    const ordB = catalogByCode.get(b.paperCode)?.paperOrder ?? 50;
    if (ordA !== ordB) return ordA - ordB;
    return a.paperCode.localeCompare(b.paperCode);
  });
  if (normalizedPapers.length === 0) {
    throw new Error('BAD_REQUEST: Select at least one valid subject for revaluation.');
  }

  const existing = db
    .prepare(
      'SELECT * FROM revaluation_applications WHERE notification_id = ? AND student_id = ?',
    )
    .get(notif.id, studentRow.id) as unknown as Record<string, unknown> | undefined;

  if (existing) {
    const activeAck = db
      .prepare(
        `SELECT acknowledgement_no FROM revaluation_acknowledgements
         WHERE application_id = ? AND status = 'Issued' LIMIT 1`,
      )
      .get(String(existing.id)) as unknown as { acknowledgement_no?: string } | undefined;
    if (activeAck?.acknowledgement_no) {
      throw new Error(
        `CONFLICT: Acknowledgement ${activeAck.acknowledgement_no} is already Issued. Void it before editing revaluation subjects.`,
      );
    }
  }

  const semesters = Array.from(new Set(normalizedPapers.map((p) => p.semester))).sort((a, b) => a - b);
  const feePerSubject = REVALUATION_FEE_PER_SUBJECT;
  const feeDue = normalizedPapers.length * feePerSubject;
  const appId = existing ? String(existing.id) : `rvapp_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();

  runInTransaction(() => {
    if (existing) {
      db.prepare(
        `UPDATE revaluation_applications
         SET semesters_json = ?,
             selected_papers_json = ?,
             subject_count = ?,
             fee_per_subject = ?,
             fee_due = ?,
             notes = ?,
             status = CASE WHEN status = 'Withdrawn' THEN 'Applied' ELSE status END,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        JSON.stringify(semesters),
        JSON.stringify(normalizedPapers),
        normalizedPapers.length,
        feePerSubject,
        feeDue,
        safeTruncate(params.notes, 300),
        nowIso,
        appId,
      );
    } else {
      db.prepare(
        `INSERT INTO revaluation_applications (
          id, notification_id, student_id, roll_no, course, batch,
          semesters_json, selected_papers_json, subject_count, fee_per_subject,
          fee_due, fee_paid, status, notes, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'Applied', ?, ?, ?, ?)`,
      ).run(
        appId,
        notif.id,
        studentRow.id,
        studentRow.reg_no,
        stuCourse,
        studentRow.batch,
        JSON.stringify(semesters),
        JSON.stringify(normalizedPapers),
        normalizedPapers.length,
        feePerSubject,
        feeDue,
        safeTruncate(params.notes, 300),
        params.actor.username,
        nowIso,
        nowIso,
      );
    }
    recalculateRevaluationApplicationFromAllocations(appId, nowIso);
  });

  reconcileRevaluationPaymentsForNotification(notif.id, params.actor.username);

  const dash = getRevaluationDashboard(notif.id, { includeHidden: true });
  const saved = dash?.applications.find((a) => a.id === appId);
  if (!saved) {
    throw new Error('Failed to load saved revaluation application.');
  }

  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: existing ? 'REVALUATION_APPLICATION_UPDATED' : 'REVALUATION_APPLICATION_CREATED',
    target: `${notif.id}:${studentRow.reg_no}`,
    details: `${studentRow.reg_no} applied revaluation for ${normalizedPapers.length} subject(s) [Rs ${feeDue}]`,
    after: { semesters, subjectCount: normalizedPapers.length, feeDue },
    ipAddress: params.ipAddress ?? null,
  });

  return saved;
}

export function deleteRevaluationApplication(params: {
  notificationId: string;
  applicationId: string;
  reason: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): void {
  const existing = db
    .prepare('SELECT * FROM revaluation_applications WHERE id = ? AND notification_id = ?')
    .get(params.applicationId, params.notificationId) as unknown as Record<string, unknown> | undefined;
  if (!existing) {
    throw new Error('NOT_FOUND: Revaluation application not found.');
  }
  const activeAck = db
    .prepare(
      `SELECT acknowledgement_no FROM revaluation_acknowledgements
       WHERE application_id = ? AND status = 'Issued' LIMIT 1`,
    )
    .get(params.applicationId) as unknown as { acknowledgement_no?: string } | undefined;
  if (activeAck?.acknowledgement_no) {
    throw new Error(
      `CONFLICT: Cannot delete application with Issued acknowledgement ${activeAck.acknowledgement_no}. Void it first.`,
    );
  }
  const linkedAllocs = db
    .prepare(
      `SELECT id, exam_fee_id FROM revaluation_payment_allocations
       WHERE application_id = ? AND status = 'active'`,
    )
    .all(params.applicationId) as unknown as Array<{ id: string; exam_fee_id: string }>;
  const nowIso = new Date().toISOString();
  runInTransaction(() => {
    db.prepare(
      `UPDATE revaluation_payment_allocations
       SET status = 'unlinked', unlink_reason = ?, unlinked_by = ?, unlinked_at = ?, updated_at = ?
       WHERE application_id = ? AND status = 'active'`,
    ).run(params.reason, params.actor.username, nowIso, nowIso, params.applicationId);

    db.prepare(
      `UPDATE revaluation_applications
       SET status = 'Withdrawn', fee_paid = 0, updated_at = ?
       WHERE id = ?`,
    ).run(nowIso, params.applicationId);
  });
  if (linkedAllocs.length > 0) {
    refreshExamFeeClassifications(linkedAllocs.map((a) => a.exam_fee_id));
  }
  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: 'REVALUATION_APPLICATION_WITHDRAWN',
    target: `${params.notificationId}:${String(existing.roll_no || params.applicationId)}`,
    details: `Withdrew revaluation application ${params.applicationId}`,
    reason: params.reason,
    ipAddress: params.ipAddress ?? null,
  });
}

export function attachRevaluationFeeAllocation(params: {
  notificationId: string;
  applicationId: string;
  examFeeId: string;
  amount?: number;
  reason: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): { feePaid: number; status: RevaluationApplicationStatus } {
  const cleanReason = safeTruncate(params.reason, 250);
  if (!cleanReason) {
    throw new Error('BAD_REQUEST: A mandatory reason is required to attach a revaluation receipt.');
  }

  const fee = db
    .prepare('SELECT * FROM exam_fees WHERE id = ?')
    .get(params.examFeeId) as unknown as Record<string, unknown> | undefined;
  if (!fee) {
    throw new Error('NOT_FOUND: Fee receipt not found.');
  }
  if (fee.deleted_at) {
    throw new Error('BAD_REQUEST: Cannot attach a deleted fee receipt.');
  }
  if (String(fee.fee_type || '').toLowerCase() !== 'revaluation') {
    throw new Error(
      'BAD_REQUEST: Only Revaluation Fee receipts can be attached to revaluation applications.',
    );
  }

  const appRow = db
    .prepare('SELECT * FROM revaluation_applications WHERE id = ? AND notification_id = ?')
    .get(params.applicationId, params.notificationId) as unknown as Record<string, unknown> | undefined;
  if (!appRow) {
    throw new Error('NOT_FOUND: Revaluation application not found.');
  }
  if (String(appRow.status) === 'Withdrawn') {
    throw new Error('BAD_REQUEST: Cannot attach a payment to a withdrawn revaluation application.');
  }
  const feeMatchedStuId = String(fee.matched_student_id || '').trim();
  if (feeMatchedStuId && feeMatchedStuId !== String(appRow.student_id)) {
    throw new Error(
      'BAD_REQUEST: Receipt is currently matched to a different student. Unlink or reassign the receipt student match before attaching it here.',
    );
  }

  const parentNotif = getExamNotificationById(params.notificationId);
  if (parentNotif) {
    const rel = evaluateNotificationResultsRelease(parentNotif);
    const windowMap = new Map<string, RevaluationSemesterWindowItem>();
    for (const w of rel.semesterWindows) {
      windowMap.set(`${w.courseKey}|${w.semester}`, w);
    }
    const cKey = courseKeyOf(String(appRow.course || ''), String(appRow.roll_no || ''));
    const appSems = safeJsonParse<number[]>(appRow.semesters_json, [])
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (
      !isReceiptDateWithinSemesterWindows(
        String(fee.receipt_date || ''),
        cKey === 'BALLB' ? 'BALLB' : cKey === 'LLB' ? 'LLB' : null,
        appSems,
        windowMap,
      )
    ) {
      const winSummary = appSems
        .map((s) => {
          const w = windowMap.get(`${cKey}|${s}`);
          return w && w.releaseDate
            ? `Sem ${s}: ${formatIsoDdMmYyyy(w.releaseDate)} to ${formatIsoDdMmYyyy(w.revaluationEndDate)}`
            : `Sem ${s}: Not released`;
        })
        .join(', ');
      throw new Error(
        `BAD_REQUEST: Receipt date (${formatIsoDdMmYyyy(String(fee.receipt_date || ''))}) is outside the 15-day revaluation window (${winSummary}).`,
      );
    }
  }

  const activeAck = db
    .prepare(
      `SELECT acknowledgement_no FROM revaluation_acknowledgements
       WHERE application_id = ? AND status = 'Issued' LIMIT 1`,
    )
    .get(params.applicationId) as unknown as { acknowledgement_no?: string } | undefined;
  if (activeAck?.acknowledgement_no) {
    throw new Error(
      `CONFLICT: Acknowledgement ${activeAck.acknowledgement_no} is already Issued. Void it before changing payments.`,
    );
  }

  const usedRow = db
    .prepare(
      `SELECT COALESCE(SUM(rpa.allocated_amount), 0) AS used
       FROM revaluation_payment_allocations rpa
       INNER JOIN exam_fees ef ON ef.id = rpa.exam_fee_id
       INNER JOIN exam_notifications en ON en.id = rpa.notification_id
       WHERE rpa.exam_fee_id = ? AND rpa.status = 'active' AND ef.deleted_at IS NULL AND en.deleted_at IS NULL`,
    )
    .get(params.examFeeId) as unknown as { used: number };
  const avail = Math.max(0, Number(((Number(fee.amount) || 0) - (Number(usedRow?.used) || 0)).toFixed(2)));
  if (avail <= 0.009) {
    throw new Error('BAD_REQUEST: This revaluation receipt has no remaining unallocated balance.');
  }

  const appPaidRow = db
    .prepare(
      `SELECT COALESCE(SUM(allocated_amount), 0) AS paid
       FROM revaluation_payment_allocations
       WHERE application_id = ? AND status = 'active'`,
    )
    .get(params.applicationId) as unknown as { paid: number };
  const paidSoFar = Number(appPaidRow?.paid) || 0;
  const need = Math.max(0, Number(((Number(appRow.fee_due) || 0) - paidSoFar).toFixed(2)));

  let reqAmt =
    params.amount !== undefined && params.amount !== null && Number.isFinite(params.amount)
      ? Number(Number(params.amount).toFixed(2))
      : need > 0
        ? Math.min(avail, need)
        : avail;
  if (reqAmt <= 0 || reqAmt > avail + 0.009) {
    throw new Error(`BAD_REQUEST: Invalid allocation amount (available: Rs ${avail}).`);
  }
  reqAmt = Math.min(avail, reqAmt);

  const nowIso = new Date().toISOString();
  let result: { feePaid: number; status: RevaluationApplicationStatus } = {
    feePaid: paidSoFar,
    status: String(appRow.status) as RevaluationApplicationStatus,
  };

  runInTransaction(() => {
    const existingPair = db
      .prepare(
        `SELECT id FROM revaluation_payment_allocations
         WHERE exam_fee_id = ? AND application_id = ? AND status = 'active'`,
      )
      .get(params.examFeeId, params.applicationId) as unknown as { id: string } | undefined;

    if (existingPair) {
      db.prepare(
        `UPDATE revaluation_payment_allocations
         SET allocated_amount = ROUND(allocated_amount + ?, 2),
             match_mode = 'manual',
             allocated_by = ?,
             notes = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(reqAmt, params.actor.username, cleanReason, nowIso, existingPair.id);
    } else {
      db.prepare(
        `INSERT INTO revaluation_payment_allocations (
          id, exam_fee_id, application_id, notification_id, student_id,
          allocated_amount, match_mode, allocated_by, notes, status,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'manual', ?, ?, 'active', ?, ?)`,
      ).run(
        `rvalloc_${crypto.randomUUID()}`,
        params.examFeeId,
        params.applicationId,
        params.notificationId,
        String(appRow.student_id),
        reqAmt,
        params.actor.username,
        cleanReason,
        nowIso,
        nowIso,
      );
    }
    const calc = recalculateRevaluationApplicationFromAllocations(params.applicationId, nowIso);
    if (calc) result = calc;
  });

  refreshExamFeeClassifications([params.examFeeId]);
  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: 'REVALUATION_FEE_ATTACHED',
    target: `${params.notificationId}:${String(appRow.roll_no)}`,
    details: `Manually attached Rs ${reqAmt} from receipt ${String(fee.receipt_no || fee.id)} to revaluation application`,
    reason: cleanReason,
    ipAddress: params.ipAddress ?? null,
  });

  return result;
}

export function unlinkRevaluationFeeAllocation(params: {
  notificationId: string;
  allocationId: string;
  reason: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): { feePaid: number; status: RevaluationApplicationStatus } {
  const cleanReason = safeTruncate(params.reason, 250);
  if (!cleanReason) {
    throw new Error('BAD_REQUEST: A mandatory reason is required to unlink a revaluation payment.');
  }

  const alloc = db
    .prepare(
      `SELECT * FROM revaluation_payment_allocations
       WHERE id = ? AND notification_id = ? AND status = 'active'`,
    )
    .get(params.allocationId, params.notificationId) as unknown as Record<string, unknown> | undefined;
  if (!alloc) {
    throw new Error('NOT_FOUND: Active revaluation payment allocation not found.');
  }

  const activeAck = db
    .prepare(
      `SELECT acknowledgement_no FROM revaluation_acknowledgements
       WHERE application_id = ? AND status = 'Issued' LIMIT 1`,
    )
    .get(String(alloc.application_id)) as unknown as { acknowledgement_no?: string } | undefined;
  if (activeAck?.acknowledgement_no) {
    throw new Error(
      `CONFLICT: Acknowledgement ${activeAck.acknowledgement_no} is Issued. Void it before unlinking payment.`,
    );
  }

  const nowIso = new Date().toISOString();
  let result: { feePaid: number; status: RevaluationApplicationStatus } = {
    feePaid: 0,
    status: 'Applied',
  };

  runInTransaction(() => {
    db.prepare(
      `UPDATE revaluation_payment_allocations
       SET status = 'unlinked', unlink_reason = ?, unlinked_by = ?, unlinked_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(cleanReason, params.actor.username, nowIso, nowIso, params.allocationId);

    const calc = recalculateRevaluationApplicationFromAllocations(String(alloc.application_id), nowIso);
    if (calc) result = calc;
  });

  refreshExamFeeClassifications([String(alloc.exam_fee_id)]);
  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: 'REVALUATION_FEE_UNLINKED',
    target: `${params.notificationId}:${String(alloc.application_id)}`,
    details: `Unlinked revaluation allocation ${params.allocationId} (Rs ${Number(alloc.allocated_amount) || 0})`,
    reason: cleanReason,
    ipAddress: params.ipAddress ?? null,
  });

  return result;
}

export function issueRevaluationAcknowledgement(params: {
  notificationId: string;
  applicationId: string;
  replacesAckId?: string;
  reason?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): RevaluationAcknowledgementRecord {
  const appRow = db
    .prepare('SELECT * FROM revaluation_applications WHERE id = ? AND notification_id = ?')
    .get(params.applicationId, params.notificationId) as unknown as Record<string, unknown> | undefined;
  if (!appRow) {
    throw new Error('NOT_FOUND: Revaluation application not found.');
  }
  if (String(appRow.status) === 'Withdrawn') {
    throw new Error('BAD_REQUEST: Cannot issue acknowledgement for a withdrawn application.');
  }

  const existingIssued = db
    .prepare(
      `SELECT * FROM revaluation_acknowledgements
       WHERE application_id = ? AND status = 'Issued' LIMIT 1`,
    )
    .get(params.applicationId) as unknown as Record<string, unknown> | undefined;
  if (existingIssued) {
    return serializeRevaluationAckRow(existingIssued);
  }

  const nowIso = new Date().toISOString();
  const recalc = recalculateRevaluationApplicationFromAllocations(params.applicationId, nowIso);
  const feeDue = Number(appRow.fee_due) || 0;
  const feePaid = recalc?.feePaid ?? (Number(appRow.fee_paid) || 0);
  if (feeDue <= 0 || feePaid + 0.009 < feeDue) {
    throw new Error(
      `BAD_REQUEST: Revaluation fee is not fully paid yet (Paid Rs ${feePaid} of Rs ${feeDue}).`,
    );
  }

  const payRows = db
    .prepare(
      `SELECT ef.receipt_no, ef.payment_ref
       FROM revaluation_payment_allocations rpa
       INNER JOIN exam_fees ef ON ef.id = rpa.exam_fee_id
       WHERE rpa.application_id = ?
         AND rpa.status = 'active'
         AND ef.deleted_at IS NULL
         AND ef.fee_type = 'Revaluation'
       ORDER BY ef.receipt_date ASC, rpa.created_at ASC`,
    )
    .all(params.applicationId) as unknown as Array<{ receipt_no: string; payment_ref: string }>;
  const receiptNos = Array.from(new Set(payRows.map((p) => String(p.receipt_no || '').trim()).filter(Boolean)));
  const txIds = Array.from(new Set(payRows.map((p) => String(p.payment_ref || '').trim()).filter(Boolean)));

  let resolvedReplacesAckId = '';
  let resolvedReplacesAckNo = '';
  if (params.replacesAckId) {
    const prev = db
      .prepare('SELECT id, acknowledgement_no FROM revaluation_acknowledgements WHERE id = ?')
      .get(params.replacesAckId) as unknown as { id: string; acknowledgement_no: string } | undefined;
    if (prev) {
      resolvedReplacesAckId = prev.id;
      resolvedReplacesAckNo = prev.acknowledgement_no;
    }
  }

  const ackId = `rvack_${crypto.randomUUID()}`;
  const ackNo = generateRevaluationAckNumber();
  const token = crypto.randomBytes(6).toString('hex').toUpperCase();

  runInTransaction(() => {
    db.prepare(
      `INSERT INTO revaluation_acknowledgements (
        id, acknowledgement_no, verification_token, notification_id, application_id,
        student_id, roll_no, semesters_json, selected_papers_json, fee_per_subject,
        total_fee_due, total_fee_paid, receipt_nos_json, transaction_ids_json,
        issued_by, issued_at, status, replaces_ack_id, replaces_ack_no
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Issued', ?, ?)`,
    ).run(
      ackId,
      ackNo,
      token,
      params.notificationId,
      params.applicationId,
      String(appRow.student_id),
      String(appRow.roll_no),
      String(appRow.semesters_json || '[]'),
      String(appRow.selected_papers_json || '[]'),
      Number(appRow.fee_per_subject) || REVALUATION_FEE_PER_SUBJECT,
      feeDue,
      feePaid,
      JSON.stringify(receiptNos),
      JSON.stringify(txIds),
      params.actor.username,
      nowIso,
      resolvedReplacesAckId,
      resolvedReplacesAckNo,
    );

    db.prepare(
      `UPDATE revaluation_applications
       SET status = 'Acknowledged',
           acknowledgement_no = ?,
           verification_token = ?,
           issued_by = ?,
           issued_at = ?,
           fee_paid = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(ackNo, token, params.actor.username, nowIso, feePaid, nowIso, params.applicationId);
  });

  const saved = db
    .prepare('SELECT * FROM revaluation_acknowledgements WHERE id = ?')
    .get(ackId) as unknown as Record<string, unknown>;
  const ack = serializeRevaluationAckRow(saved);

  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: 'REVALUATION_ACKNOWLEDGEMENT_ISSUED',
    target: `${params.notificationId}:${String(appRow.roll_no)}`,
    details: `Issued revaluation acknowledgement ${ackNo} (Rs ${feePaid})`,
    after: ack,
    reason: safeTruncate(params.reason, 250) || undefined,
    ipAddress: params.ipAddress ?? null,
  });

  return ack;
}

export function voidRevaluationAcknowledgement(params: {
  notificationId: string;
  ackId: string;
  reason: string;
  reissue?: boolean;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  voided: RevaluationAcknowledgementRecord;
  reissued: RevaluationAcknowledgementRecord | null;
} {
  const cleanReason = safeTruncate(params.reason, 250);
  if (!cleanReason) {
    throw new Error('BAD_REQUEST: A mandatory reason is required to void a revaluation acknowledgement.');
  }

  const row = db
    .prepare('SELECT * FROM revaluation_acknowledgements WHERE id = ? AND notification_id = ?')
    .get(params.ackId, params.notificationId) as unknown as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error('NOT_FOUND: Revaluation acknowledgement not found.');
  }
  const before = serializeRevaluationAckRow(row);
  if (before.status === 'Voided') {
    throw new Error('BAD_REQUEST: This revaluation acknowledgement is already voided.');
  }

  const nowIso = new Date().toISOString();
  runInTransaction(() => {
    db.prepare(
      `UPDATE revaluation_acknowledgements
       SET status = 'Voided', voided_by = ?, voided_at = ?, void_reason = ?
       WHERE id = ?`,
    ).run(params.actor.username, nowIso, cleanReason, params.ackId);

    recalculateRevaluationApplicationFromAllocations(before.applicationId, nowIso);
  });

  const voidedRow = db
    .prepare('SELECT * FROM revaluation_acknowledgements WHERE id = ?')
    .get(params.ackId) as unknown as Record<string, unknown>;
  const voided = serializeRevaluationAckRow(voidedRow);

  let reissued: RevaluationAcknowledgementRecord | null = null;
  if (params.reissue) {
    try {
      reissued = issueRevaluationAcknowledgement({
        notificationId: params.notificationId,
        applicationId: before.applicationId,
        replacesAckId: before.id,
        reason: `Reissued after voiding ${before.acknowledgementNo}: ${cleanReason}`,
        actor: params.actor,
        ipAddress: params.ipAddress ?? null,
      });
    } catch {
      reissued = null;
    }
  }

  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: 'REVALUATION_ACKNOWLEDGEMENT_VOIDED',
    target: `${params.notificationId}:${before.acknowledgementNo}`,
    details: `Voided revaluation acknowledgement ${before.acknowledgementNo}`,
    before,
    after: voided,
    reason: cleanReason,
    ipAddress: params.ipAddress ?? null,
  });

  return { voided, reissued };
}

export function hideRevaluationAcknowledgement(params: {
  notificationId: string;
  ackId: string;
  reason?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): RevaluationAcknowledgementRecord {
  const row = db
    .prepare('SELECT * FROM revaluation_acknowledgements WHERE id = ? AND notification_id = ?')
    .get(params.ackId, params.notificationId) as unknown as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error('NOT_FOUND: Revaluation acknowledgement not found.');
  }
  const ack = serializeRevaluationAckRow(row);
  if (ack.status !== 'Voided') {
    throw new Error('BAD_REQUEST: Only voided revaluation acknowledgements can be hidden.');
  }

  const nowIso = new Date().toISOString();
  const cleanReason = safeTruncate(params.reason, 250) || 'Hidden from list';
  db.prepare(
    `UPDATE revaluation_acknowledgements
     SET hidden_at = ?, hidden_by = ?, hide_reason = ?
     WHERE id = ?`,
  ).run(nowIso, params.actor.username, cleanReason, params.ackId);

  const updated = db
    .prepare('SELECT * FROM revaluation_acknowledgements WHERE id = ?')
    .get(params.ackId) as unknown as Record<string, unknown>;
  return serializeRevaluationAckRow(updated);
}

export function getRevaluationDashboard(
  notificationId: string,
  opts?: { includeHidden?: boolean },
): RevaluationDashboardResponse | null {
  const notif = getExamNotificationById(notificationId);
  if (!notif) return null;

  const rel = evaluateNotificationResultsRelease(notif);
  const releasedLLBSet = new Set(rel.releasedSemestersByProgramme.LLB);
  const releasedBALLBSet = new Set(rel.releasedSemestersByProgramme.BALLB);

  const appRows = db
    .prepare(
      `SELECT * FROM revaluation_applications
       WHERE notification_id = ? AND status != 'Withdrawn'
       ORDER BY updated_at DESC, roll_no ASC`,
    )
    .all(notificationId) as unknown as Array<Record<string, unknown>>;

  const stuRows = db
    .prepare('SELECT id, reg_no, course, batch, data_json FROM students WHERE deleted = 0')
    .all() as unknown as Array<{
    id: string;
    reg_no: string;
    course: string;
    batch: string;
    data_json: string;
  }>;
  const studentMetaMap = new Map<string, { fullName: string; regNo: string; course: string; batch: string }>();
  for (const s of stuRows) {
    let fullName = '';
    try {
      fullName = String((JSON.parse(s.data_json) as { fullName?: string }).fullName || '');
    } catch {
      fullName = '';
    }
    studentMetaMap.set(String(s.id), {
      fullName,
      regNo: String(s.reg_no || ''),
      course: String(s.course || ''),
      batch: String(s.batch || ''),
    });
  }

  const activeAllocs = db
    .prepare(
      `SELECT rpa.*, ef.receipt_id, ef.receipt_no, ef.receipt_date, ef.fee_head, ef.amount,
              ef.payment_mode, ef.payment_ref
       FROM revaluation_payment_allocations rpa
       INNER JOIN exam_fees ef ON ef.id = rpa.exam_fee_id
       WHERE rpa.notification_id = ?
         AND rpa.status = 'active'
         AND ef.deleted_at IS NULL
       ORDER BY ef.receipt_date ASC, rpa.created_at ASC`,
    )
    .all(notificationId) as unknown as Array<Record<string, unknown>>;

  const allocsByApp = new Map<string, RevaluationAllocatedReceiptItem[]>();
  for (const a of activeAllocs) {
    const appId = String(a.application_id);
    const list = allocsByApp.get(appId) || [];
    list.push({
      allocationId: String(a.id),
      examFeeId: String(a.exam_fee_id),
      receiptId: String(a.receipt_id || ''),
      receiptNo: String(a.receipt_no || ''),
      receiptDate: String(a.receipt_date || ''),
      feeHead: String(a.fee_head || 'Revaluation Fee') as ExamFeeHead,
      amount: Number(a.amount) || 0,
      allocatedAmount: Number(a.allocated_amount) || 0,
      paymentMode: String(a.payment_mode || ''),
      paymentRef: String(a.payment_ref || ''),
      matchMode: String(a.match_mode) === 'manual' ? 'manual' : 'auto',
    });
    allocsByApp.set(appId, list);
  }

  const includeHidden = Boolean(opts?.includeHidden);
  const ackRows = db
    .prepare(
      includeHidden
        ? `SELECT * FROM revaluation_acknowledgements WHERE notification_id = ? ORDER BY issued_at DESC`
        : `SELECT * FROM revaluation_acknowledgements WHERE notification_id = ? AND hidden_at IS NULL ORDER BY issued_at DESC`,
    )
    .all(notificationId) as unknown as Array<Record<string, unknown>>;
  const acknowledgements = ackRows.map(serializeRevaluationAckRow);
  const issuedAckByAppId = new Map<string, RevaluationAcknowledgementRecord>();
  for (const ack of acknowledgements) {
    if (ack.status === 'Issued' && !issuedAckByAppId.has(ack.applicationId)) {
      issuedAckByAppId.set(ack.applicationId, ack);
    }
  }

  const rawPaperResults = db
    .prepare('SELECT student_id, semester, paper_code, status, data_json FROM results')
    .all() as unknown as Array<{
    student_id: string;
    semester: number;
    paper_code: string;
    status: string;
    data_json: string;
  }>;
  const allPaperResults = rawPaperResults.map((pr) => {
    const parsed = safeJsonParse<{
      subject?: string;
      grade?: string;
      totalMarks?: number;
      status?: string;
      clearedThrough?: string;
    }>(pr.data_json, {});
    return {
      student_id: String(pr.student_id || ''),
      semester: Number(pr.semester) || 0,
      paper_code: String(pr.paper_code || ''),
      subject: String(parsed.subject || ''),
      grade: String(parsed.grade || ''),
      total_marks: Number(parsed.totalMarks || 0),
      status: String(parsed.status || pr.status || ''),
      cleared_through: String(parsed.clearedThrough || ''),
    };
  });
  const resultsByStuSem = new Map<string, typeof allPaperResults>();
  for (const pr of allPaperResults) {
    const k = `${pr.student_id}|${pr.semester}`;
    const list = resultsByStuSem.get(k) || [];
    list.push(pr);
    resultsByStuSem.set(k, list);
  }

  const applications: RevaluationApplicationRecord[] = appRows.map((r) => {
    const appId = String(r.id);
    const stuId = String(r.student_id);
    const meta = studentMetaMap.get(stuId);
    const semesters = safeJsonParse<number[]>(r.semesters_json, []);
    const rawSelectedPapers = safeJsonParse<RevaluationSelectedPaper[]>(r.selected_papers_json, []);
    const selectedPapers: RevaluationSelectedPaper[] = rawSelectedPapers.map((sp) => {
      const semResults = resultsByStuSem.get(`${stuId}|${Number(sp.semester) || 0}`) || [];
      const cur = semResults.find(
        (sr) => sr.paper_code.toUpperCase() === String(sp.paperCode || '').toUpperCase(),
      );
      if (!cur) return sp;

      const beforeStatus = String(sp.status || '');
      const currentStatus = cur.status;
      const beforeGrade = String(sp.grade || '').toUpperCase();
      const currentGrade = String(cur.grade || '').toUpperCase();
      const beforeMarks = Number(sp.totalMarks || 0);
      const currentMarks = Number(cur.total_marks || 0);
      const clearedViaRv = cur.cleared_through === 'Revaluation' && currentStatus === 'Pass';

      let outcomeStatus: RevaluationSelectedPaper['outcomeStatus'] = 'No Change';
      if (clearedViaRv) {
        outcomeStatus = 'Cleared via RV';
      } else if (beforeStatus && beforeStatus !== 'Pass' && currentStatus === 'Pass') {
        outcomeStatus = 'Cleared';
      } else if (
        (beforeGrade && currentGrade && beforeGrade !== currentGrade) ||
        (beforeMarks > 0 && currentMarks > 0 && beforeMarks !== currentMarks)
      ) {
        outcomeStatus = 'Grade Changed';
      }

      return {
        ...sp,
        currentGrade: cur.grade || undefined,
        currentTotalMarks: cur.total_marks || undefined,
        currentStatus: currentStatus || undefined,
        clearedThrough: cur.cleared_through || undefined,
        outcomeStatus,
      };
    });

    const hasCleared = selectedPapers.some(
      (p) => p.outcomeStatus === 'Cleared via RV' || p.outcomeStatus === 'Cleared',
    );
    const hasChanged = selectedPapers.some((p) => p.outcomeStatus === 'Grade Changed');
    const rvOutcomeSummary: RevaluationApplicationRecord['rvOutcomeSummary'] = hasCleared
      ? 'Cleared'
      : hasChanged
        ? 'Changed'
        : 'No Change';

    const allocs = allocsByApp.get(appId) || [];
    const ack = issuedAckByAppId.get(appId) || null;
    const feeDue = Number(r.fee_due) || 0;
    const feePaid = allocs.reduce((sum, a) => sum + Number(a.allocatedAmount || 0), 0);
    const status: RevaluationApplicationStatus = ack
      ? 'Acknowledged'
      : feeDue > 0 && feePaid >= feeDue - 0.009
        ? 'Paid'
        : 'Applied';

    return {
      id: appId,
      notificationId: String(r.notification_id),
      studentId: stuId,
      rollNo: meta?.regNo || String(r.roll_no || ''),
      fullName: meta?.fullName || String(r.roll_no || ''),
      course: meta?.course || String(r.course || ''),
      batch: meta?.batch || String(r.batch || ''),
      semesters,
      selectedPapers,
      subjectCount: Number(r.subject_count) || selectedPapers.length,
      feePerSubject: Number(r.fee_per_subject) || REVALUATION_FEE_PER_SUBJECT,
      feeDue,
      feePaid,
      status,
      rvOutcomeSummary,
      transactionIds: Array.from(new Set(allocs.map((a) => a.paymentRef).filter(Boolean))),
      receiptNos: Array.from(new Set(allocs.map((a) => a.receiptNo).filter(Boolean))),
      allocations: allocs,
      acknowledgementNo: ack?.acknowledgementNo || String(r.acknowledgement_no || ''),
      verificationToken: ack?.verificationToken || String(r.verification_token || ''),
      issuedBy: ack?.issuedBy || String(r.issued_by || ''),
      issuedAt: ack?.issuedAt || String(r.issued_at || ''),
      notes: String(r.notes || ''),
      createdBy: String(r.created_by || ''),
      createdAt: String(r.created_at || ''),
      updatedAt: String(r.updated_at || ''),
    };
  });

  // Load synced Revaluation Fee receipts
  const usedAllRevalRows = db
    .prepare(
      `SELECT rpa.exam_fee_id, COALESCE(SUM(rpa.allocated_amount), 0) AS used
       FROM revaluation_payment_allocations rpa
       INNER JOIN exam_notifications en ON en.id = rpa.notification_id
       INNER JOIN exam_fees ef ON ef.id = rpa.exam_fee_id
       WHERE rpa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL
       GROUP BY rpa.exam_fee_id`,
    )
    .all() as unknown as Array<{ exam_fee_id: string; used: number }>;
  const usedRevalMap = new Map<string, number>();
  for (const u of usedAllRevalRows) {
    usedRevalMap.set(String(u.exam_fee_id), Number(u.used) || 0);
  }

  const revalFeeRows = db
    .prepare(
      `SELECT id, receipt_id, receipt_no, receipt_date, academic_year, fee_head, fee_type,
              amount, payment_mode, payment_ref, counter, roll_no, student_name,
              matched_student_id, matched, classification, synced_at
       FROM exam_fees
       WHERE deleted_at IS NULL AND fee_type = 'Revaluation'
       ORDER BY receipt_date DESC, updated_at DESC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  const receipts = revalFeeRows.map((rf) => {
    const id = String(rf.id);
    const amount = Number(rf.amount) || 0;
    const allocatedAmount = Number((usedRevalMap.get(id) || 0).toFixed(2));
    return {
      id,
      receiptId: String(rf.receipt_id || ''),
      receiptNo: String(rf.receipt_no || ''),
      receiptDate: String(rf.receipt_date || ''),
      academicYear: String(rf.academic_year || ''),
      feeHead: String(rf.fee_head || 'Revaluation Fee') as ExamFeeHead,
      feeType: 'Revaluation' as ExamFeeType,
      amount,
      allocatedAmount,
      unallocatedAmount: Math.max(0, Number((amount - allocatedAmount).toFixed(2))),
      paymentMode: String(rf.payment_mode || ''),
      paymentRef: String(rf.payment_ref || ''),
      counter: String(rf.counter || ''),
      rollNo: String(rf.roll_no || ''),
      studentName: String(rf.student_name || ''),
      matchedStudentId: String(rf.matched_student_id || ''),
      matched: Number(rf.matched) === 1,
      classification: String(rf.classification || 'Unallocated'),
      syncedAt: String(rf.synced_at || ''),
    };
  });

  // Build candidate search options with released-semester subjects for this exam
  const regCandidateRows = db
    .prepare(
      `SELECT DISTINCT er.student_id, st.reg_no, st.course, st.batch, st.data_json
       FROM exam_registrations er
       INNER JOIN students st ON st.id = er.student_id
       WHERE er.notification_id = ? AND er.status != 'Withdrawn' AND st.deleted = 0
       ORDER BY st.reg_no ASC`,
    )
    .all(notificationId) as unknown as Array<{
    student_id: string;
    reg_no: string;
    course: string;
    batch: string;
    data_json: string;
  }>;

  const catalogByCourseSem = new Map<string, PaperCatalogRecord[]>();
  for (const cp of getAllPaperCatalog()) {
    const key = `${cp.courseKey}|${cp.semester}`;
    const list = catalogByCourseSem.get(key) || [];
    list.push(cp);
    catalogByCourseSem.set(key, list);
  }
  for (const list of catalogByCourseSem.values()) {
    list.sort((a, b) => a.paperOrder - b.paperOrder || a.paperCode.localeCompare(b.paperCode));
  }

  // resultsByStuSem already built above

  const regSemsByStu = new Map<string, Set<number>>();
  const regSemRows = db
    .prepare(
      `SELECT student_id, semester FROM exam_registrations
       WHERE notification_id = ? AND status != 'Withdrawn'`,
    )
    .all(notificationId) as unknown as Array<{ student_id: string; semester: number }>;
  for (const rs of regSemRows) {
    const set = regSemsByStu.get(String(rs.student_id)) || new Set<number>();
    set.add(Number(rs.semester) || 0);
    regSemsByStu.set(String(rs.student_id), set);
  }

  const candidateSeedList =
    regCandidateRows.length > 0
      ? regCandidateRows
      : stuRows.map((s) => ({
          student_id: s.id,
          reg_no: s.reg_no,
          course: s.course,
          batch: s.batch,
          data_json: s.data_json,
        }));

  const candidates: RevaluationCandidateSearchEntry[] = [];
  for (const cs of candidateSeedList) {
    const cKey = courseKeyOf(cs.course, cs.reg_no);
    const releasedForCourse = cKey === 'BALLB' ? releasedBALLBSet : cKey === 'LLB' ? releasedLLBSet : new Set<number>();
    if (releasedForCourse.size === 0) continue;

    let fullName = '';
    try {
      fullName = String((JSON.parse(cs.data_json) as { fullName?: string }).fullName || '');
    } catch {
      fullName = '';
    }

    const stuRegSems = regSemsByStu.get(cs.student_id);
    const availableSemesters = Array.from(releasedForCourse)
      .filter((sem) => !stuRegSems || stuRegSems.size === 0 || stuRegSems.has(sem))
      .sort((a, b) => a - b);

    const subjectsBySemester: Record<number, RevaluationDashboardResponse['candidates'][number]['subjectsBySemester'][number]> = {};
    for (const sem of availableSemesters) {
      const stuRes = resultsByStuSem.get(`${cs.student_id}|${sem}`) || [];
      const catPapers = catalogByCourseSem.get(`${cKey}|${sem}`) || [];
      const resMap = new Map<string, (typeof stuRes)[number]>();
      for (const sr of stuRes) {
        resMap.set(String(sr.paper_code || '').toUpperCase(), sr);
      }

      const paperMap = new Map<string, RevaluationDashboardResponse['candidates'][number]['subjectsBySemester'][number][number]>();
      for (const cp of catPapers) {
        const sr = resMap.get(cp.paperCode.toUpperCase());
        paperMap.set(cp.paperCode.toUpperCase(), {
          semester: sem,
          paperCode: cp.paperCode,
          paperName: cp.paperName,
          paperType: cp.paperType,
          grade: sr?.grade,
          totalMarks: sr ? Number(sr.total_marks) : undefined,
          status: sr?.status,
        });
      }
      for (const sr of stuRes) {
        const code = String(sr.paper_code || '').toUpperCase();
        if (!code || paperMap.has(code)) continue;
        paperMap.set(code, {
          semester: sem,
          paperCode: code,
          paperName: sr.subject || code,
          grade: sr.grade,
          totalMarks: Number(sr.total_marks),
          status: sr.status,
        });
      }

      const orderMap = new Map(catPapers.map((c) => [c.paperCode.toUpperCase(), c.paperOrder]));
      subjectsBySemester[sem] = Array.from(paperMap.values()).sort((a, b) => {
        const oa = orderMap.get(a.paperCode.toUpperCase()) ?? 50;
        const ob = orderMap.get(b.paperCode.toUpperCase()) ?? 50;
        if (oa !== ob) return oa - ob;
        return a.paperCode.localeCompare(b.paperCode);
      });
    }

    if (availableSemesters.length > 0) {
      candidates.push({
        studentId: cs.student_id,
        regNo: cs.reg_no,
        fullName: fullName || cs.reg_no,
        course: cs.course,
        batch: cs.batch,
        availableSemesters,
        subjectsBySemester,
      });
    }
  }

  const totalDue = Number(applications.reduce((s, a) => s + a.feeDue, 0).toFixed(2));
  const totalPaid = Number(applications.reduce((s, a) => s + a.feePaid, 0).toFixed(2));

  return {
    notification: notif,
    resultsReleased: rel.resultsReleased,
    acceptingApplications: rel.acceptingApplications,
    releaseReason: rel.releaseReason,
    releasedSemestersByProgramme: rel.releasedSemestersByProgramme,
    openSemestersByProgramme: rel.openSemestersByProgramme,
    semesterWindows: rel.semesterWindows,
    applications,
    receipts,
    acknowledgements,
    candidates,
    summary: {
      totalApplications: applications.length,
      appliedCount: applications.filter((a) => a.status === 'Applied').length,
      paidCount: applications.filter((a) => a.status === 'Paid').length,
      acknowledgedCount: applications.filter((a) => a.status === 'Acknowledged').length,
      totalSubjects: applications.reduce((s, a) => s + a.subjectCount, 0),
      totalDue,
      totalPaid,
    },
  };
}

