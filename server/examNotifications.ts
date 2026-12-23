import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { DB_PATH_RESOLVED, db, runInTransaction, writeAuditLog } from './db.ts';
import { parseNotificationPdfBuffer } from './examNotificationParser.ts';
import {
  courseKeyOf,
  notificationProgrammeKeyOf,
  normKey,
} from '../src/data/aknuCatalog.ts';
import { stripBbaFromText } from '../src/utils/acknowledgementFormat.ts';
import type {
  BatchAdvanceCandidate,
  BatchSemesterHistoryEntry,
  BatchSemesterProgressRecord,
  CandidateAllocatedReceiptItem,
  CandidatePaymentExplanationPayload,
  CandidateReceiptExplanationItem,
  CombinedExamCandidate,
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
  NotificationDeletePreview,
  NotificationProgrammeKey,
  PaperCatalogRecord,
  PaperCatalogType,
  PaperResultRecord,
  PaymentCleanupAckConflict,
  PaymentCleanupAffectedStudent,
  PaymentCleanupReport,
  ReconcileAffectedReceiptItem,
  ReconcileAffectedStudentItem,
  ReconcileBatchSummary,
  ReconcileIssuedAckConflict,
  ReconcilePreviewResult,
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
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') || '|' || COALESCE(MAX(deleted_at), '') FROM exam_fees) AS fees,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') FROM exam_fee_allocations) AS allocs,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(issued_at), '') || '|' || COALESCE(MAX(voided_at), '') || '|' || COALESCE(MAX(hidden_at), '') FROM exam_acknowledgements WHERE notification_id = ?) AS acks,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') FROM student_optional_choices) AS opt,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') FROM student_semester_overrides) AS ovr,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(created_at), '') FROM student_arrear_adjustments WHERE notification_id = ? OR notification_id = '') AS adj,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(updated_at), '') FROM student_supplementary_selections WHERE notification_id = ?) AS ssel,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(created_at), '') || '|' || COALESCE(MAX(undone_at), '') FROM legacy_cleanup_batches WHERE notification_id = ?) AS lcb,
         (SELECT COUNT(*) || '|' || COALESCE(MAX(created_at), '') FROM payment_cleanup_reports) AS pcr`,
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
    .prepare('SELECT data_json FROM students WHERE deleted = 0 ORDER BY reg_no ASC')
    .all() as unknown as Array<{ data_json: string }>;
  const students = stuRows.map((r) => JSON.parse(r.data_json) as StudentRecord);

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
    rollNo: String(row.roll_no || ''),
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

function loadCandidateInputs(
  notificationId: string,
  preloadedBase?: PreloadedAcademicBase,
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
  const baseData = preloadedBase ?? loadAllStudentsAndResults();
  const { students, results, readmissionHistory } = baseData;
  const catalog = preloadedBase?.catalog ?? getAllPaperCatalog();
  const batchProgress =
    preloadedBase?.batchProgress ??
    ensureBatchSemesterProgressSeeded('system', new Date(), {
      students,
      results,
      readmissionHistory,
    });

  const choiceRows = db
    .prepare('SELECT * FROM student_optional_choices')
    .all() as unknown as Array<Record<string, unknown>>;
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
    .prepare('SELECT * FROM student_semester_overrides')
    .all() as unknown as Array<Record<string, unknown>>;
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
      "SELECT * FROM student_arrear_adjustments WHERE notification_id = ? OR notification_id = ''",
    )
    .all(notificationId) as unknown as Array<Record<string, unknown>>;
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
    ? (db
        .prepare('SELECT * FROM student_supplementary_selections WHERE notification_id = ?')
        .all(notificationId) as unknown as Array<Record<string, unknown>>)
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
    const prevRegRows = db
      .prepare(
        `SELECT er.student_id, er.semester, er.papers_snapshot_json
         FROM exam_registrations er
         INNER JOIN exam_notifications en ON en.id = er.notification_id
         WHERE er.notification_id != ? AND en.deleted_at IS NULL`,
      )
      .all(notificationId) as unknown as Array<{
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

  const baseData = preloadedBase ?? loadAllStudentsAndResults();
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
  const existingChoiceRows = db
    .prepare(
      'SELECT student_id, semester, optional_group, paper_code, is_exception, source, notification_id FROM student_optional_choices',
    )
    .all() as unknown as Array<{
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
      const inputs = loadCandidateInputs(notification.id, {
        students,
        results,
        readmissionHistory,
        catalog,
        batchProgress,
      });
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

  const openNotifications = getAllExamNotifications('active').filter((n) => n.status === 'open');
  const openWindows = openNotifications
    .map((n) => computeNotificationPaymentWindow(n))
    .filter((w) => w.isConfigured);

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
  const allocMap = new Map<string, number>();
  for (const r of activeAllocRows) {
    allocMap.set(String(r.exam_fee_id), Number(r.total_allocated) || 0);
  }

  const feeSql = targetIds
    ? `SELECT id, receipt_date, capture, received_at, synced_at, created_at, amount,
              timing_classification, classification, classification_reason
       FROM exam_fees
       WHERE deleted_at IS NULL AND id IN (${targetIds.map(() => '?').join(', ')})`
    : `SELECT id, receipt_date, capture, received_at, synced_at, created_at, amount,
              timing_classification, classification, classification_reason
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
    timing_classification: string;
    classification: string;
    classification_reason: string;
  }>;

  const updates: Array<{
    id: string;
    timingClassification: string;
    classification: string;
    reason: string;
  }> = [];

  for (const row of feeRows) {
    const allocatedAmount = allocMap.get(String(row.id)) || 0;
    const computed = classifyExamFeeReceipt({
      receiptDate: String(row.receipt_date || ''),
      capture: String(row.capture || 'live') as ExamFeeCaptureMode,
      receivedAt: String(row.received_at || row.synced_at || row.created_at || ''),
      allocatedAmount,
      totalAmount: Number(row.amount) || 0,
      explicitClassification: String(row.classification || ''),
      openWindows,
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
  }>;
  trimmedAllocations: Array<{
    allocationId: string;
    examFeeId: string;
    registrationId: string;
    previousAmount: number;
    nextAmount: number;
  }>;
  createdAllocations: Array<{
    allocationId: string;
    examFeeId: string;
    registrationId: string;
    addedAmount: number;
    existedBefore: boolean;
    previousAmount: number;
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
}

interface NotificationReconcilePlan {
  notification: ExamNotificationRecord;
  paymentWindow: ReturnType<typeof computeNotificationPaymentWindow>;
  targetRegs: PlannedTargetReg[];
  staleZeroDeleteIds: string[];
  unlinks: PlannedUnlinkOp[];
  trims: PlannedTrimOp[];
  additions: PlannedAddOp[];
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
              ef.fee_head, ef.fee_type, ef.amount AS fee_amount, ef.classification AS fee_classification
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

  // Group allocations by registration to check manual + chronological auto usage against feeDue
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

  // Track cumulative fee_id usage inside this notification after evaluation
  const usedThisNotifByFee = new Map<string, number>();
  const keptPairTotals = new Map<string, number>();

  for (const [regId, regAllocs] of allocsByRegId.entries()) {
    const targetReg = targetByRegId.get(regId);
    const isProtectedStudent =
      (targetReg && protectedStudentIds.has(targetReg.studentId)) ||
      regAllocs.some((a) => protectedStudentIds.has(String(a.student_id)));

    // Reserve manual allocations first
    let paidAccum = 0;
    for (const a of regAllocs) {
      if (String(a.match_mode || 'auto') === 'manual') {
        const amt = Number(a.allocated_amount) || 0;
        paidAccum = Number((paidAccum + amt).toFixed(2));
        const fId = String(a.exam_fee_id);
        usedThisNotifByFee.set(fId, Number(((usedThisNotifByFee.get(fId) || 0) + amt).toFixed(2)));
        keptPairTotals.set(`${fId}|${regId}`, amt);
      }
    }

    for (const a of regAllocs) {
      if (String(a.match_mode || 'auto') === 'manual') continue;
      const allocId = String(a.id);
      const feeId = String(a.exam_fee_id);
      const stuId = String(a.student_id);
      const receiptDate = String(a.receipt_date || '');
      const receiptNo = String(a.receipt_no || '');
      const receiptId = String(a.receipt_id || '');
      const rollNo = String(targetReg?.rollNo || a.fee_roll_no || '');
      const stuName = studentLookup.get(stuId)?.fullName || String(a.student_name || '');
      const currentAmt = Number(a.allocated_amount) || 0;
      const allocKind: 'Regular' | 'Supplementary' =
        String(a.kind) === 'Supplementary' ? 'Supplementary' : 'Regular';
      const allocSem = Number(a.semester) || 0;

      const isSuppReceipt =
        String(a.fee_type || '').toLowerCase() === 'supplementary' ||
        String(a.fee_head || '').toLowerCase() === 'ug supply fee';
      const expectedReceiptKind: 'Regular' | 'Supplementary' = isSuppReceipt
        ? 'Supplementary'
        : 'Regular';

      let invalidReason = '';
      if (String(a.fee_classification || '') === 'Ignored') {
        invalidReason = 'Receipt is marked Ignored';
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
          });
          pairAmountAfter.delete(`${feeId}|${regId}`);
        }
        continue;
      }

      const feeDue = targetReg!.feeDue;
      const need = Math.max(0, Number((feeDue - paidAccum).toFixed(2)));
      if (need <= 0.009) {
        const excessReason = `Fee due (₹${feeDue}) is already covered by earlier receipt(s) or manual allocation`;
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
            reason: excessReason,
          });
          if (!ackConflictStudentMap.has(stuId)) {
            ackConflictStudentMap.set(stuId, `${receiptNo || feeId}: ${excessReason}`);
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
            reason: excessReason,
          });
          pairAmountAfter.delete(`${feeId}|${regId}`);
        }
        continue;
      }

      if (currentAmt > need + 0.009) {
        const trimReason = `Allocated amount (₹${currentAmt}) exceeds remaining fee due (₹${need})`;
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
            reason: trimReason,
          });
          if (!ackConflictStudentMap.has(stuId)) {
            ackConflictStudentMap.set(stuId, `${receiptNo || feeId}: ${trimReason}`);
          }
          paidAccum = Number((paidAccum + currentAmt).toFixed(2));
          usedThisNotifByFee.set(
            feeId,
            Number(((usedThisNotifByFee.get(feeId) || 0) + currentAmt).toFixed(2)),
          );
          keptPairTotals.set(`${feeId}|${regId}`, currentAmt);
        } else {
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
            reason: trimReason,
          });
          paidAccum = Number((paidAccum + need).toFixed(2));
          usedThisNotifByFee.set(
            feeId,
            Number(((usedThisNotifByFee.get(feeId) || 0) + need).toFixed(2)),
          );
          pairAmountAfter.set(`${feeId}|${regId}`, need);
          keptPairTotals.set(`${feeId}|${regId}`, need);
        }
        continue;
      }

      // Valid allocation kept as-is
      paidAccum = Number((paidAccum + currentAmt).toFixed(2));
      usedThisNotifByFee.set(
        feeId,
        Number(((usedThisNotifByFee.get(feeId) || 0) + currentAmt).toFixed(2)),
      );
      keptPairTotals.set(`${feeId}|${regId}`, currentAmt);
    }

    simPaidByReg.set(regId, paidAccum);
  }

  for (const tr of targetRegs) {
    if (!simPaidByReg.has(tr.regId)) {
      simPaidByReg.set(tr.regId, 0);
    }
  }

  // Simulate matching remaining eligible in-window receipts when notification is open and payment window configured
  const additions: PlannedAddOp[] = [];
  if (notification.status === 'open' && paymentWindow.isConfigured) {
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

    const stuIdByRoll = new Map<string, string>();
    for (const st of inputs.students) {
      if (st.deleted || st.status === 'Discontinued' || st.transferStatus === 'Transferred Out') {
        continue;
      }
      const cr = cleanRollMatch(st.regNo);
      if (cr) stuIdByRoll.set(cr, st.id);
    }

    const regsByStuAndKind = new Map<string, PlannedTargetReg[]>();
    for (const tr of targetRegs) {
      if (tr.currentStatus === 'Withdrawn' || tr.currentStatus === 'Exempt') continue;
      const listKey = `${tr.studentId}|${tr.kind}`;
      const list = regsByStuAndKind.get(listKey) || [];
      list.push(tr);
      regsByStuAndKind.set(listKey, list);
    }
    for (const list of regsByStuAndKind.values()) {
      list.sort((a, b) => a.semester - b.semester);
    }

    const activePairIdByKey = new Map<string, string>();
    for (const a of activeAllocRows) {
      activePairIdByKey.set(`${String(a.exam_fee_id)}|${String(a.registration_id)}`, String(a.id));
    }

    const feeRows = db
      .prepare(
        `SELECT id, receipt_id, receipt_no, receipt_date, student_name, roll_no,
                fee_head, fee_type, amount, matched_student_id, classification, capture, received_at, synced_at, created_at
         FROM exam_fees
         WHERE deleted_at IS NULL AND classification != 'Ignored'
         ORDER BY receipt_date ASC, created_at ASC, id ASC`,
      )
      .all() as unknown as Array<Record<string, unknown>>;

    for (const fee of feeRows) {
      const feeId = String(fee.id);
      const receiptDate = String(fee.receipt_date || '');
      if (!isDateInPaymentWindow(receiptDate, paymentWindow)) continue;

      const matchedStuId = String(fee.matched_student_id || '');
      const stuId =
        (matchedStuId
          ? inputs.students.find(
              (s) =>
                s.id === matchedStuId &&
                !s.deleted &&
                s.status !== 'Discontinued' &&
                s.transferStatus !== 'Transferred Out',
            )?.id
          : undefined) || stuIdByRoll.get(cleanRollMatch(fee.roll_no));
      if (!stuId) continue;

      // Do not automatically modify registrations with Issued Acknowledgements
      if (protectedStudentIds.has(stuId)) continue;

      const totalAmount = Number(fee.amount) || 0;
      const alreadyUsedAll = Number(
        ((usedOtherNotifsByFee.get(feeId) || 0) + (usedThisNotifByFee.get(feeId) || 0)).toFixed(2),
      );
      let avail = Number((totalAmount - alreadyUsedAll).toFixed(2));
      if (avail <= 0.009) continue;

      const isSuppReceipt =
        String(fee.fee_type || '').toLowerCase() === 'supplementary' ||
        String(fee.fee_head || '').toLowerCase() === 'ug supply fee';
      const targetKind: 'Regular' | 'Supplementary' = isSuppReceipt ? 'Supplementary' : 'Regular';
      const targets = regsByStuAndKind.get(`${stuId}|${targetKind}`) || [];
      if (targets.length === 0) continue;

      for (const t of targets) {
        if (avail <= 0.009) break;
        const pairKey = `${feeId}|${t.regId}`;
        if (manualUnlinkedPairKeys.has(pairKey)) continue;

        const paidSoFar = simPaidByReg.get(t.regId) || 0;
        const need = Math.max(0, Number((t.feeDue - paidSoFar).toFixed(2)));
        if (need <= 0.009) continue;

        const allocAmt = Math.min(avail, need);
        simPaidByReg.set(t.regId, Number((paidSoFar + allocAmt).toFixed(2)));
        avail = Number((avail - allocAmt).toFixed(2));
        usedThisNotifByFee.set(
          feeId,
          Number(((usedThisNotifByFee.get(feeId) || 0) + allocAmt).toFixed(2)),
        );

        const prevPairTotal = keptPairTotals.get(pairKey) || 0;
        const existedBefore = activePairIdByKey.has(pairKey) && prevPairTotal > 0;
        keptPairTotals.set(pairKey, Number((prevPairTotal + allocAmt).toFixed(2)));

        additions.push({
          examFeeId: feeId,
          registrationId: t.regId,
          notificationId: notification.id,
          studentId: stuId,
          kind: targetKind,
          semester: t.semester,
          addedAmount: allocAmt,
          existedBefore,
          existingAllocId: existedBefore ? activePairIdByKey.get(pairKey)! : '',
          previousPairAmount: prevPairTotal,
          reason: `Auto-matched ${targetKind} Sem ${t.semester}`,
        });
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
      rollNo: String(fr?.roll_no || regMapAll.get(u.registrationId)?.rollNo || ''),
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
      rollNo: String(fr?.roll_no || regMapAll.get(t.registrationId)?.rollNo || ''),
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
      rollNo: String(fr?.roll_no || regMapAll.get(add.registrationId)?.rollNo || ''),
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

  // Combine targetRegs + any existing non-stale reg rows (for accurate before/after)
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
        `${allocationsTrimmedCount} allocation(s) will be trimmed to match exact fee due.`,
      );
    }
    if (receiptsAllocatedCount > 0) {
      summaryLines.push(
        `${receiptsAllocatedCount} in-window receipt(s) will be newly allocated.`,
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

  return {
    notification,
    paymentWindow,
    targetRegs,
    staleZeroDeleteIds,
    unlinks,
    trims,
    additions,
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
      // Rule 7: Leave existing registration untouched if student holds an Issued Acknowledgement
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

    if (pruneOutOfWindow) {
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

      for (const u of plan.unlinks) {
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
        });
      }

      const trimStmt = db.prepare(
        `UPDATE exam_fee_allocations
         SET allocated_amount = ?, updated_at = ?
         WHERE id = ? AND status = 'active'`,
      );
      for (const t of plan.trims) {
        trimStmt.run(t.nextAmount, nowIso, t.allocationId);
        undoPayload.trimmedAllocations.push({
          allocationId: t.allocationId,
          examFeeId: t.examFeeId,
          registrationId: t.registrationId,
          previousAmount: t.previousAmount,
          nextAmount: t.nextAmount,
        });
      }
    }

    // Apply in-window additions when open & window configured
    if (plan.notification.status === 'open' && plan.paymentWindow.isConfigured) {
      const insertAlloc = db.prepare(`
        INSERT INTO exam_fee_allocations (
          id, exam_fee_id, registration_id, notification_id, student_id, kind, semester,
          allocated_amount, match_mode, allocated_by, notes, status,
          unlink_reason, unlinked_by, unlinked_at, cleanup_batch_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?, ?, 'active', '', '', '', '', ?, ?)
      `);
      const updExistingAlloc = db.prepare(
        `UPDATE exam_fee_allocations
         SET allocated_amount = ROUND(allocated_amount + ?, 2), updated_at = ?
         WHERE id = ? AND status = 'active'`,
      );

      // When pruneOutOfWindow is false, existing active allocations were NOT removed,
      // so skip additions that would collide on capacity against unpruned allocations.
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
            `SELECT id, allocated_amount FROM exam_fee_allocations
             WHERE exam_fee_id = ? AND registration_id = ? AND status = 'active'
             LIMIT 1`,
          )
          .get(add.examFeeId, add.registrationId) as unknown as
          | { id: string; allocated_amount: number }
          | undefined;

        let allocId = '';
        let prevAmt = 0;
        if (existingPair) {
          allocId = String(existingPair.id);
          prevAmt = Number(existingPair.allocated_amount) || 0;
          updExistingAlloc.run(grantAmt, nowIso, allocId);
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
        });
      }
    }

    // Recompute fee_paid and status strictly from active exam_fee_allocations (protecting Issued Acks)
    const { activeByStudent } = loadAcknowledgementsForNotification(plan.notification.id);
    const totalPayRows = db
      .prepare(
        `SELECT er.id AS reg_id, er.student_id, er.kind, er.fee_due, er.status,
                COALESCE(SUM(CASE WHEN efa.status = 'active' AND ef.id IS NOT NULL AND ef.deleted_at IS NULL AND COALESCE(ef.classification, '') != 'Ignored' THEN efa.allocated_amount ELSE 0 END), 0) AS total_paid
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
  if (plan.preview.hasChanges) {
    batchId = `recbatch_${crypto.randomUUID()}`;
    const undoPayload = applyPlanOperationsToDb({
      plan,
      actorUsername: params.actor.username,
      pruneOutOfWindow: true,
      cleanupBatchId: batchId,
    });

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
  } else {
    // Still ensure upserted registrations are in sync without altering allocations
    syncRegistrationsAndMatchPayments(notif.id, params.actor.username, { pruneOutOfWindow: false });
  }

  refreshExamFeeClassifications();
  const payload = buildNotificationCandidatesPayload(notif, { skipAutoSync: true });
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
           SET allocated_amount = ?, updated_at = ?
           WHERE id = ? AND status = 'active'`,
        ).run(c.previousAmount, nowIso, c.allocationId);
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
         SET allocated_amount = ?, updated_at = ?
         WHERE id = ? AND status = 'active'`,
      ).run(t.previousAmount, nowIso, t.allocationId);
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
               updated_at = ?
           WHERE id = ?`,
        ).run(nowIso, u.allocationId);
      }
      touchedRegIds.add(u.registrationId);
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
       ORDER BY en.created_at DESC, er.kind ASC, er.semester ASC`,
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

function matchFeesFastIntoExistingRegistrations(params: {
  notification: ExamNotificationRecord;
  studentIds: string[];
  actorUsername: string;
}): string[] {
  const { notification, studentIds, actorUsername } = params;
  if (notification.status !== 'open') return [];
  const paymentWindow = computeNotificationPaymentWindow(notification);
  if (!paymentWindow.isConfigured) return [];
  const cleanStudentIds = Array.from(
    new Set(studentIds.map((id) => String(id || '').trim()).filter(Boolean)),
  );
  if (cleanStudentIds.length === 0) return [];

  const stuPlaceholders = cleanStudentIds.map(() => '?').join(', ');
  const touchedFeeIds: string[] = [];

  runInTransaction(() => {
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
    const regRows = db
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
    if (regRows.length === 0) return;

    const regsByStuAndKind = new Map<
      string,
      Array<{ id: string; studentId: string; kind: 'Regular' | 'Supplementary'; semester: number; feeDue: number }>
    >();
    const regIds: string[] = [];
    for (const r of regRows) {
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

    const feeRows = db
      .prepare(
        `SELECT id, receipt_date, fee_head, fee_type, amount, matched_student_id
         FROM exam_fees
         WHERE deleted_at IS NULL
           AND classification != 'Ignored'
           AND matched_student_id IN (${actPlaceholders})
         ORDER BY receipt_date ASC, created_at ASC, id ASC`,
      )
      .all(...activeStudentIds) as unknown as Array<{
      id: string;
      receipt_date: string;
      fee_head: string;
      fee_type: string;
      amount: number;
      matched_student_id: string;
    }>;
    const inWindowFees = feeRows.filter((f) =>
      isDateInPaymentWindow(String(f.receipt_date || ''), paymentWindow),
    );
    if (inWindowFees.length === 0) return;

    const feePlaceholders = inWindowFees.map(() => '?').join(', ');
    const feeIdsList = inWindowFees.map((f) => String(f.id));

    const usedAllRows = db
      .prepare(
        `SELECT efa.exam_fee_id, COALESCE(SUM(efa.allocated_amount), 0) AS used
         FROM exam_fee_allocations efa
         INNER JOIN exam_notifications en ON en.id = efa.notification_id
         WHERE efa.status = 'active'
           AND en.deleted_at IS NULL
           AND efa.exam_fee_id IN (${feePlaceholders})
         GROUP BY efa.exam_fee_id`,
      )
      .all(...feeIdsList) as unknown as Array<{ exam_fee_id: string; used: number }>;
    const usedByFee = new Map<string, number>();
    for (const r of usedAllRows) {
      usedByFee.set(String(r.exam_fee_id), Number(r.used) || 0);
    }

    const regPlaceholders = regIds.map(() => '?').join(', ');
    const regPaidRows = db
      .prepare(
        `SELECT efa.registration_id, COALESCE(SUM(efa.allocated_amount), 0) AS paid
         FROM exam_fee_allocations efa
         INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
         WHERE efa.registration_id IN (${regPlaceholders})
           AND efa.status = 'active'
           AND ef.deleted_at IS NULL
           AND COALESCE(ef.classification, '') != 'Ignored'
         GROUP BY efa.registration_id`,
      )
      .all(...regIds) as unknown as Array<{ registration_id: string; paid: number }>;
    const paidByReg = new Map<string, number>();
    for (const r of regPaidRows) {
      paidByReg.set(String(r.registration_id), Number(r.paid) || 0);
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

    const existingActivePairRows = db
      .prepare(
        `SELECT id, exam_fee_id, registration_id
         FROM exam_fee_allocations
         WHERE notification_id = ? AND status = 'active' AND student_id IN (${actPlaceholders})`,
      )
      .all(notification.id, ...activeStudentIds) as unknown as Array<{
      id: string;
      exam_fee_id: string;
      registration_id: string;
    }>;
    const existingPairId = new Map<string, string>();
    for (const p of existingActivePairRows) {
      existingPairId.set(`${String(p.exam_fee_id)}|${String(p.registration_id)}`, String(p.id));
    }

    const nowIso = new Date().toISOString();
    const insertAlloc = db.prepare(`
      INSERT INTO exam_fee_allocations (
        id, exam_fee_id, registration_id, notification_id, student_id, kind, semester,
        allocated_amount, match_mode, allocated_by, notes, status,
        unlink_reason, unlinked_by, unlinked_at, cleanup_batch_id,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?, ?, 'active', '', '', '', '', ?, ?)
    `);
    const updExistingAlloc = db.prepare(
      `UPDATE exam_fee_allocations
       SET allocated_amount = ROUND(allocated_amount + ?, 2), updated_at = ?
       WHERE id = ? AND status = 'active'`,
    );
    const changedRegIds = new Set<string>();

    for (const fee of inWindowFees) {
      const feeId = String(fee.id);
      const stuId = String(fee.matched_student_id);
      const totalAmount = Number(fee.amount) || 0;
      const usedNow = usedByFee.get(feeId) || 0;
      let avail = Math.max(0, Number((totalAmount - usedNow).toFixed(2)));
      if (avail <= 0.009) continue;

      const isSupp =
        String(fee.fee_type || '').toLowerCase() === 'supplementary' ||
        String(fee.fee_head || '').toLowerCase() === 'ug supply fee';
      const targetKind: 'Regular' | 'Supplementary' = isSupp ? 'Supplementary' : 'Regular';
      const targets = regsByStuAndKind.get(`${stuId}|${targetKind}`) || [];
      if (targets.length === 0) continue;

      for (const t of targets) {
        if (avail <= 0.009) break;
        const pairKey = `${feeId}|${t.id}`;
        if (manualUnlinkedKeys.has(pairKey)) continue;

        const paidSoFar = paidByReg.get(t.id) || 0;
        const need = Math.max(0, Number((t.feeDue - paidSoFar).toFixed(2)));
        if (need <= 0.009) continue;

        const grantAmt = Math.min(avail, need);
        if (grantAmt <= 0.009) continue;

        const prevAllocId = existingPairId.get(pairKey);
        if (prevAllocId) {
          updExistingAlloc.run(grantAmt, nowIso, prevAllocId);
        } else {
          const newId = `alloc_${crypto.randomUUID()}`;
          insertAlloc.run(
            newId,
            feeId,
            t.id,
            notification.id,
            stuId,
            targetKind,
            t.semester,
            grantAmt,
            actorUsername,
            `Auto-matched ${targetKind} Sem ${t.semester}`,
            nowIso,
            nowIso,
          );
          existingPairId.set(pairKey, newId);
        }

        avail = Number((avail - grantAmt).toFixed(2));
        usedByFee.set(feeId, Number(((usedByFee.get(feeId) || 0) + grantAmt).toFixed(2)));
        paidByReg.set(t.id, Number((paidSoFar + grantAmt).toFixed(2)));
        changedRegIds.add(t.id);
        touchedFeeIds.push(feeId);
      }
    }

    for (const rid of changedRegIds) {
      recalculateRegistrationRowStatus(rid, nowIso);
    }
  });

  return touchedFeeIds;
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
              ef.payment_ref, ef.receipt_no, ef.receipt_date, ef.fee_head, ef.fee_type,
              ef.amount AS total_amount, ef.classification AS fee_classification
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
      payment_ref: string;
      receipt_no: string;
      receipt_date: string;
      fee_head: ExamFeeHead;
      fee_type: string;
      total_amount: number;
      fee_classification: string;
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
    });
    allocReceiptsByReg.set(p.registration_id, rList);
  }

  // Surplus & out-of-window computation strictly for target studentIds
  const rollsByStuId = new Map<string, string>();
  const stuIdByRoll = new Map<string, string>();
  for (const c of prevPayload.combined || []) {
    if (targetSet.has(c.studentId)) {
      rollsByStuId.set(c.studentId, c.regNo);
      const cr = cleanRollMatch(c.regNo);
      if (cr) stuIdByRoll.set(cr, c.studentId);
    }
  }
  const candDueCheck = new Map<string, { hasRegZeroBalance: boolean; hasSuppZeroBalance: boolean }>();
  for (const r of regRows) {
    const sid = String(r.student_id);
    const due = Number(r.fee_due) || 0;
    const paid = paidByReg.get(String(r.id)) || 0;
    const cur = candDueCheck.get(sid) || { hasRegZeroBalance: false, hasSuppZeroBalance: false };
    if (String(r.kind) === 'Regular' && due - paid <= 0.009) cur.hasRegZeroBalance = true;
    if (String(r.kind) === 'Supplementary' && due > 0 && due - paid <= 0.009) {
      cur.hasSuppZeroBalance = true;
    }
    candDueCheck.set(sid, cur);
  }

  const targetRolls = Array.from(stuIdByRoll.keys());
  const rollPlaceholders = targetRolls.map(() => '?').join(', ');
  const stuFeeRows = (
    targetRolls.length > 0
      ? db
          .prepare(
            `SELECT id, matched_student_id, roll_no, fee_head, fee_type, amount, receipt_date
             FROM exam_fees
             WHERE deleted_at IS NULL
               AND classification != 'Ignored'
               AND (matched_student_id IN (${placeholders})
                 OR UPPER(REPLACE(roll_no, ' ', '')) IN (${rollPlaceholders}))`,
          )
          .all(...cleanIds, ...targetRolls)
      : db
          .prepare(
            `SELECT id, matched_student_id, roll_no, fee_head, fee_type, amount, receipt_date
             FROM exam_fees
             WHERE deleted_at IS NULL
               AND classification != 'Ignored'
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

  const surplusByStudent = new Map<string, number>();
  for (const fee of stuFeeRows) {
    const stuId =
      (fee.matched_student_id && targetSet.has(fee.matched_student_id)
        ? fee.matched_student_id
        : '') || stuIdByRoll.get(cleanRollMatch(fee.roll_no)) || '';
    if (!stuId || !targetSet.has(stuId)) continue;
    const totalAmt = Number(fee.amount) || 0;
    const usedAmt = usedAllByFee.get(fee.id) || 0;
    const unalloc = Number((totalAmt - usedAmt).toFixed(2));
    if (unalloc <= 0.009) continue;

    const allocatedHere = feeIdsAllocatedHereByStu.get(stuId)?.has(fee.id) ?? false;
    const inThisWindow =
      paymentWindow.isConfigured && isDateInPaymentWindow(fee.receipt_date, paymentWindow);
    const isSuppReceipt =
      String(fee.fee_type || '').toLowerCase() === 'supplementary' ||
      String(fee.fee_head || '').toLowerCase() === 'ug supply fee';
    const dueInfo = candDueCheck.get(stuId);
    const matchesSatisfiedKind = isSuppReceipt
      ? Boolean(dueInfo?.hasSuppZeroBalance)
      : Boolean(dueInfo?.hasRegZeroBalance);

    if (allocatedHere || (inThisWindow && matchesSatisfiedKind)) {
      surplusByStudent.set(
        stuId,
        Number(((surplusByStudent.get(stuId) || 0) + unalloc).toFixed(2)),
      );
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

  const regByIdMap = new Map<string, Record<string, unknown>>();
  for (const r of regRows) regByIdMap.set(String(r.id), r);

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

    const unallocatedSurplusAmount = Number((surplusByStudent.get(sid) || 0).toFixed(2));
    const hasOverpaymentWarning = unallocatedSurplusAmount > 0.009;
    const ackConflictReason =
      studentAckConflict.get(sid) || persistedCleanupConflictMap.get(sid) || '';
    const hasAckConflict = Boolean(ackConflictReason);
    const hasOutOfWindowMatch = Boolean(studentOutOfWindow.get(sid));
    const hasVoidedAckMissingPayment = Boolean(!ack && voidedAck && !everyActiveCompPaid);

    const needsAttentionReasons: string[] = [];
    if (pendingBadge) needsAttentionReasons.push(pendingBadge);
    if (item.needsVerification) needsAttentionReasons.push('Verify optional paper');
    if (regularComponents.some((rc) => rc.missingOptionalGroups.length > 0)) {
      needsAttentionReasons.push('Missing optional paper choice');
    }
    if (hasOverpaymentWarning) needsAttentionReasons.push('Unallocated / Overpaid');
    if (hasAckConflict) needsAttentionReasons.push('Issued Ack Conflict');
    if (hasVoidedAckMissingPayment) {
      needsAttentionReasons.push('Acknowledgement voided - payment missing');
    }
    if (hasOutOfWindowMatch) {
      needsAttentionReasons.push('Out-of-Window Match (Reconcile needed)');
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
      `SELECT efa.id AS allocation_id, efa.registration_id, efa.exam_fee_id,
              efa.allocated_amount, efa.match_mode,
              ef.payment_ref, ef.receipt_no, ef.receipt_date, ef.fee_head, ef.amount AS total_amount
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
      allocated_amount: number;
      match_mode: 'auto' | 'manual';
      payment_ref: string;
      receipt_no: string;
      receipt_date: string;
      fee_head: ExamFeeHead;
      total_amount: number;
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
    const stuId = regStuIdByRegId.get(p.registration_id);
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

  // Compute Unallocated / Overpaid surplus & Attention Metadata per candidate student
  const stuIdByRoll = new Map<string, string>();
  for (const st of inputs.students) {
    const cr = cleanRollMatch(st.regNo);
    if (cr) stuIdByRoll.set(cr, st.id);
  }
  const candDueCheck = new Map<
    string,
    { hasRegZeroBalance: boolean; hasSuppZeroBalance: boolean }
  >();
  for (const r of regRows) {
    const sid = String(r.student_id);
    const due = Number(r.fee_due) || 0;
    const paid = paidByReg.get(String(r.id)) || 0;
    const cur = candDueCheck.get(sid) || {
      hasRegZeroBalance: false,
      hasSuppZeroBalance: false,
    };
    if (String(r.kind) === 'Regular' && due - paid <= 0.009) {
      cur.hasRegZeroBalance = true;
    }
    if (String(r.kind) === 'Supplementary' && due > 0 && due - paid <= 0.009) {
      cur.hasSuppZeroBalance = true;
    }
    candDueCheck.set(sid, cur);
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
      `SELECT id, matched_student_id, roll_no, fee_head, fee_type, amount, receipt_date
       FROM exam_fees
       WHERE deleted_at IS NULL AND classification != 'Ignored'`,
    )
    .all() as unknown as Array<{
      id: string;
      matched_student_id: string;
      roll_no: string;
      fee_head: string;
      fee_type: string;
      amount: number;
      receipt_date: string;
    }>;

  const surplusByStudent = new Map<string, number>();
  for (const fee of allActiveFees) {
    const stuId = fee.matched_student_id || stuIdByRoll.get(cleanRollMatch(fee.roll_no));
    if (!stuId) continue;
    const totalAmt = Number(fee.amount) || 0;
    const usedAmt = usedAllByFee.get(fee.id) || 0;
    const unalloc = Number((totalAmt - usedAmt).toFixed(2));
    if (unalloc <= 0.009) continue;

    const allocatedHere = feeIdsAllocatedToThisNotifByStu.get(stuId)?.has(fee.id) ?? false;
    const inThisWindow =
      paymentWindow.isConfigured && isDateInPaymentWindow(fee.receipt_date, paymentWindow);
    const isSuppReceipt =
      String(fee.fee_type || '').toLowerCase() === 'supplementary' ||
      String(fee.fee_head || '').toLowerCase() === 'ug supply fee';
    const dueInfo = candDueCheck.get(stuId);
    const matchesSatisfiedKind = isSuppReceipt
      ? Boolean(dueInfo?.hasSuppZeroBalance)
      : Boolean(dueInfo?.hasRegZeroBalance);

    if (allocatedHere || (inThisWindow && matchesSatisfiedKind)) {
      surplusByStudent.set(
        stuId,
        Number(((surplusByStudent.get(stuId) || 0) + unalloc).toFixed(2)),
      );
    }
  }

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

  const studentAttentionMeta = new Map<
    string,
    {
      unallocatedSurplusAmount: number;
      hasAckConflict: boolean;
      ackConflictReason: string;
      hasOutOfWindowMatch: boolean;
    }
  >();
  const allMetaStuIds = new Set<string>([
    ...surplusByStudent.keys(),
    ...(reconcilePlan ? Array.from(reconcilePlan.ackConflictStudentMap.keys()) : []),
    ...persistedCleanupConflictMap.keys(),
    ...(reconcilePlan ? Array.from(reconcilePlan.outOfWindowStudentSet.values()) : []),
  ]);
  for (const sid of allMetaStuIds) {
    const liveConflict = reconcilePlan?.ackConflictStudentMap.get(sid) || '';
    const cleanupConflict = persistedCleanupConflictMap.get(sid) || '';
    const conflictReason = liveConflict || cleanupConflict;
    studentAttentionMeta.set(sid, {
      unallocatedSurplusAmount: surplusByStudent.get(sid) || 0,
      hasAckConflict: Boolean(conflictReason),
      ackConflictReason: conflictReason,
      hasOutOfWindowMatch: reconcilePlan?.outOfWindowStudentSet.has(sid) || false,
    });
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

  const missingOptionalCount = assembled.regular.filter(
    (c) => c.missingOptionalGroups.length > 0,
  ).length;
  const needsAttentionCount = assembled.combined.filter((c) => c.needsAttention).length;
  const regPaidSuppPendingCount = assembled.combined.filter(
    (c) => c.pendingBadge === 'Supplementary pending',
  ).length;
  const suppPaidRegPendingCount = assembled.combined.filter(
    (c) => c.pendingBadge === 'Regular pending',
  ).length;
  const needsVerificationCount = assembled.combined.filter((c) => c.needsVerification).length;
  const overpaidCount = assembled.combined.filter((c) => c.hasOverpaymentWarning).length;
  const ackConflictCount = assembled.combined.filter((c) => c.hasAckConflict).length;
  const voidedAckMissingPaymentCount = assembled.combined.filter(
    (c) => c.hasVoidedAckMissingPayment,
  ).length;
  const hiddenAcknowledgementCount = Math.max(
    0,
    allAcknowledgements.length - visibleAcknowledgements.length,
  );
  const outOfWindowMatchCount = assembled.combined.filter((c) => c.hasOutOfWindowMatch).length;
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
    summary: {
      regularCount: assembled.regular.length,
      arrearsCount: assembled.arrears.length,
      missingOptionalCount,
      feeConfigured: Boolean(freshNotif.feeSchedule),
      needsAttentionCount,
      regPaidSuppPendingCount,
      suppPaidRegPendingCount,
      acknowledgementCount: activeByStudent.size,
      needsVerificationCount,
      overpaidCount,
      ackConflictCount,
      voidedAckMissingPaymentCount,
      hiddenAcknowledgementCount,
      outOfWindowMatchCount,
    },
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

  if (!skipSync) {
    syncRegistrationsAndMatchPayments(notificationId, actor.username);
  }
  const payload = buildNotificationCandidatesPayload(notif, { skipAutoSync: true });
  const combined = (payload.combined || []).find((c) => c.studentId === studentId);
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
  const ackNo = generateAcknowledgementNumber();
  const verificationToken = crypto.randomBytes(6).toString('hex').toUpperCase();
  const nowIso = new Date().toISOString();

  runInTransaction(() => {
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

  return { voided, reissued };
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

  const stuRows = db
    .prepare('SELECT id, reg_no, data_json FROM students WHERE deleted = 0')
    .all() as unknown as Array<{ id: string; reg_no: string; data_json: string }>;
  let student: StudentRecord | null = null;
  for (const r of stuRows) {
    if (cleanRollMatch(r.reg_no) === cleanRoll || cleanRollMatch(r.id) === cleanRoll) {
      student = JSON.parse(r.data_json) as StudentRecord;
      break;
    }
  }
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
    syncRegistrationsAndMatchPayments(notif.id, 'eligibility-api');
  }
  const payload = buildNotificationCandidatesPayload(notif, { skipAutoSync: true });
  const combined = (payload.combined || []).find(
    (c) => c.studentId === student!.id || cleanRollMatch(c.regNo) === cleanRoll,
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
        .map((a) => `${a.kind} Sem ${a.semester} (₹${a.amount}${a.matchMode === 'manual' ? ', manual' : ''})`)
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

  const rawNotifTitle = String(row.notification_title || ack.notificationId);
  const notifTitle = stripBbaFromText(rawNotifTitle) || rawNotifTitle;
  const sessionLabel = String(row.session_label || '');
  const course = String(row.student_course || '');
  const batch = String(row.student_batch || '');
  const rollNo = String(row.student_reg_no || ack.rollNo || '');
  const isVoided = ack.status === 'Voided';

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
        <div><div class="lbl">Roll No</div><div class="val mono">${escapeHtml(rollNo)}</div></div>
        <div><div class="lbl">Programme / Batch</div><div class="val">${escapeHtml(course)}${batch ? ` · ${escapeHtml(batch)}` : ''}</div></div>
        <div><div class="lbl">Notification</div><div class="val">${escapeHtml(notifTitle)}${sessionLabel ? ` (${escapeHtml(sessionLabel)})` : ''}</div></div>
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
      });
    } catch (err) {
      if (attached?.filePath) removeNotificationFileIfPresent(attached.filePath);
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to create exam notification.',
      });
      return;
    }

    syncRegistrationsAndMatchPayments(id, actor.username);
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
    });

    if (oldFileToDelete && oldFileToDelete !== nextFilePath) {
      removeNotificationFileIfPresent(oldFileToDelete);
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

  app.get('/api/exams/eligibility', (req: Request, res: Response, next: NextFunction) => {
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
}
