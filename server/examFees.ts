import crypto from 'node:crypto';
import type { Express, NextFunction, Request, Response } from 'express';
import { db, runInTransaction, writeAuditLog } from './db.ts';
import {
  isMaskedAadhaarFormat,
  isRawTwelveDigitAadhaarCandidate,
  redactAadhaarInString,
} from './aadhaarCrypto.ts';
import { getAutomationSettings } from './automationHub.ts';
import {
  confirmFeeMatchReview,
  createStudentFromFeeReview,
  DEFAULT_AUTO_LINK_NAME_THRESHOLD,
  DEFAULT_WALKIN_CONFLICT_NAME_THRESHOLD,
  DEFAULT_WALKIN_EXACT_NAME_THRESHOLD,
  DEFAULT_WALKIN_TYPO_NAME_THRESHOLD,
  listFeeCounterCorrections,
  listFeeMatchReviews,
  loadActiveStudentMetaMap,
  rejectFeeMatchReview,
  resolveIncomingRollNo,
  saveWalkinTypoVariantAlias,
  unlinkFeeMatch,
  upsertFeeMatchReviewForReceipt,
  type ActiveCandidateMeta,
  type RollResolutionResult,
} from './studentIdentity.ts';
import {
  applyFeeCounterCors,
  getExamFeePushDiagnostics,
  publishExamLiveEvent,
  recordExamFeePushTiming,
} from './liveEvents.ts';
export { applyFeeCounterCors };
import {
  recalculateRevaluationApplicationFromAllocations,
  reconcileOpenNotificationsForFeePush,
  reconcileRevaluationPaymentsForPush,
  recordNotificationPaymentDelta,
  recordNotificationPaymentDeltaAll,
  recalculateNotificationRegistrationsFromAllocations,
  refreshExamFeeClassifications,
} from './examNotifications.ts';
import { courseKeyOf, normProgramme } from '../src/data/aknuCatalog.ts';
import {
  normalizeAcademicYear,
  normalizeBatchLabel,
} from '../src/utils/examFeeNormalization.ts';
import type {
  ExamFeeAllocationSummary,
  ExamFeeCaptureMode,
  ExamFeeClassification,
  ExamFeeDeletePreview,
  ExamFeeDeletePreviewAcknowledgement,
  ExamFeeDeletePreviewStudent,
  ExamFeeDeleteResult,
  ExamFeeHead,
  ExamFeePushItemResult,
  ExamFeeRecord,
  ExamFeeRestoreResult,
  ExamFeesSummaryBucket,
  ExamFeesSummaryResponse,
  ExamFeeTimingClassification,
  ExamFeeType,
  FeeMatchReviewStatus,
} from '../src/types/academic.ts';

const NUMERIC_REG = /^\d{8,14}$/;

const VALID_EXAM_FEE_HEAD_MAP = new Map<string, { head: ExamFeeHead; defaultType: ExamFeeType }>([
  ['exam fee', { head: 'Exam Fee', defaultType: 'Regular' }],
  ['ug exam fee', { head: 'UG Exam Fee', defaultType: 'Regular' }],
  ['ug supply fee', { head: 'UG Supply Fee', defaultType: 'Supplementary' }],
  ['revaluation fee', { head: 'Revaluation Fee', defaultType: 'Revaluation' }],
]);

type FeeAuthRequest = Request & {
  authUser?: {
    id: string | null;
    username: string;
    role: string;
    permissions: {
      canView: boolean;
      canAdd: boolean;
      canEdit: boolean;
      canDelete: boolean;
    };
  };
};

interface DbExamFeeRow {
  id: string;
  receipt_id: string;
  receipt_no: string;
  receipt_date: string;
  academic_year: string;
  fee_head: ExamFeeHead;
  fee_type: ExamFeeType;
  fee_type_note?: string;
  entry_kind?: string;
  amount: number;
  payment_mode: string;
  payment_ref: string;
  counter: string;
  roll_no: string;
  student_name: string;
  father_name: string;
  course: string;
  batch: string;
  fee_student_id: string;
  matched_student_id: string;
  matched: number;
  source: string;
  capture: string;
  received_at: string;
  timing_classification: string;
  classification: string;
  classification_reason: string;
  historical_override: number;
  cleanup_batch_id: string;
  deleted_at: string | null;
  deleted_by: string;
  delete_reason: string;
  restored_at: string;
  restored_by: string;
  synced_at: string;
  created_at: string;
  updated_at: string;
}

function truncateStr(val: unknown, max: number): string {
  return String(val ?? '').trim().slice(0, max);
}

export function cleanFeeRollNo(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase();
}

function isValidIsoCalendarDate(yyyy: number, mm: number, dd: number): boolean {
  if (yyyy < 1950 || yyyy > 2100 || mm < 1 || mm > 12 || dd < 1 || dd > 31) return false;
  const dt = new Date(Date.UTC(yyyy, mm - 1, dd));
  return (
    dt.getUTCFullYear() === yyyy &&
    dt.getUTCMonth() === mm - 1 &&
    dt.getUTCDate() === dd
  );
}

export function normalizeFeeDateIso(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (ymd) {
    const y = Number(ymd[1]);
    const m = Number(ymd[2]);
    const d = Number(ymd[3]);
    return isValidIsoCalendarDate(y, m, d) ? s : '';
  }
  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (dmy) {
    const ddNum = Number(dmy[1]);
    const mmNum = Number(dmy[2]);
    const yyyyNum = Number(dmy[3]);
    if (isValidIsoCalendarDate(yyyyNum, mmNum, ddNum)) {
      return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    }
  }
  return '';
}

interface ActiveStudentMatchEntry {
  id: string;
  regNo: string;
  admissionNo: string;
  course: string;
  batch: string;
}

function loadActiveStudentMatchMaps(): {
  byRegNo: Map<string, ActiveStudentMatchEntry>;
  byId: Map<string, ActiveStudentMatchEntry>;
} {
  const rows = db
    .prepare('SELECT id, reg_no, admission_no, course, batch FROM students WHERE deleted = 0')
    .all() as unknown as Array<{
    id: string;
    reg_no: string | null;
    admission_no: string;
    course: string;
    batch: string;
  }>;
  const byRegNo = new Map<string, ActiveStudentMatchEntry>();
  const byId = new Map<string, ActiveStudentMatchEntry>();
  for (const r of rows) {
    const entry: ActiveStudentMatchEntry = {
      id: r.id,
      regNo: String(r.reg_no || '').trim(),
      admissionNo: String(r.admission_no || '').trim(),
      course: r.course,
      batch: r.batch,
    };
    byId.set(r.id, entry);
    if (entry.regNo) {
      const key = cleanFeeRollNo(entry.regNo);
      if (key) byRegNo.set(key, entry);
    }
  }
  return { byRegNo, byId };
}

function loadFeeMatchReviewMetaMap(): Map<
  string,
  {
    id: string;
    status: FeeMatchReviewStatus;
    enteredKind: 'register_no' | 'aadhaar' | 'unknown';
    conflictReason: string;
    matchMethod: string;
  }
> {
  try {
    const rows = db
      .prepare(
        `SELECT id, exam_fee_id, status, entered_kind, conflict_reason, match_method
         FROM fee_match_reviews`,
      )
      .all() as unknown as Array<{
      id: string;
      exam_fee_id: string;
      status: FeeMatchReviewStatus;
      entered_kind: 'register_no' | 'aadhaar' | 'unknown';
      conflict_reason: string;
      match_method: string;
    }>;
    const map = new Map<
      string,
      {
        id: string;
        status: FeeMatchReviewStatus;
        enteredKind: 'register_no' | 'aadhaar' | 'unknown';
        conflictReason: string;
        matchMethod: string;
      }
    >();
    for (const r of rows) {
      map.set(String(r.exam_fee_id), {
        id: String(r.id),
        status: r.status,
        enteredKind: r.entered_kind || 'unknown',
        conflictReason: redactAadhaarInString(r.conflict_reason || ''),
        matchMethod: String(r.match_method || ''),
      });
    }
    return map;
  } catch {
    return new Map();
  }
}

function loadActiveAllocationsByFeeId(): Map<string, ExamFeeAllocationSummary[]> {
  const rows = db
    .prepare(
      `SELECT efa.id, efa.exam_fee_id, efa.registration_id, efa.notification_id,
              en.title AS notification_title, efa.student_id, efa.kind, efa.semester,
              efa.allocated_amount, efa.match_mode, efa.allocated_by, efa.notes,
              efa.status, efa.created_at
       FROM exam_fee_allocations efa
       INNER JOIN exam_notifications en ON en.id = efa.notification_id
       INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
       WHERE efa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL
       ORDER BY efa.created_at ASC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;
  const map = new Map<string, ExamFeeAllocationSummary[]>();
  for (const r of rows) {
    const feeId = String(r.exam_fee_id || '');
    const list = map.get(feeId) || [];
    list.push({
      id: String(r.id),
      examFeeId: feeId,
      registrationId: String(r.registration_id),
      notificationId: String(r.notification_id),
      notificationTitle: String(r.notification_title || ''),
      studentId: String(r.student_id),
      kind: String(r.kind) === 'Supplementary' ? 'Supplementary' : 'Regular',
      semester: Number(r.semester) || 0,
      allocatedAmount: Number(r.allocated_amount) || 0,
      matchMode: String(r.match_mode) === 'manual' ? 'manual' : 'auto',
      allocatedBy: String(r.allocated_by || 'system'),
      notes: String(r.notes || ''),
      status: String(r.status) === 'unlinked' ? 'unlinked' : 'active',
      createdAt: String(r.created_at || ''),
    });
    map.set(feeId, list);
  }

  // Also include Revaluation allocations on Revaluation Fee receipts
  const revalRows = db
    .prepare(
      `SELECT rpa.id, rpa.exam_fee_id, rpa.application_id, rpa.notification_id,
              en.title AS notification_title, rpa.student_id,
              ra.semesters_json AS semesters_json,
              rpa.allocated_amount, rpa.match_mode, rpa.allocated_by, rpa.notes,
              rpa.status, rpa.created_at
       FROM revaluation_payment_allocations rpa
       INNER JOIN revaluation_applications ra ON ra.id = rpa.application_id
       INNER JOIN exam_notifications en ON en.id = rpa.notification_id
       INNER JOIN exam_fees ef ON ef.id = rpa.exam_fee_id
       WHERE rpa.status = 'active' AND en.deleted_at IS NULL AND ef.deleted_at IS NULL
       ORDER BY rpa.created_at ASC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;
  for (const r of revalRows) {
    const feeId = String(r.exam_fee_id || '');
    const list = map.get(feeId) || [];
    let sems: number[] = [];
    try {
      sems = JSON.parse(String(r.semesters_json || '[]')) as number[];
    } catch {
      sems = [];
    }
    list.push({
      id: String(r.id),
      examFeeId: feeId,
      registrationId: String(r.application_id),
      notificationId: String(r.notification_id),
      notificationTitle: String(r.notification_title || ''),
      studentId: String(r.student_id),
      kind: 'Revaluation',
      semester: Number(sems[0]) || 0,
      allocatedAmount: Number(r.allocated_amount) || 0,
      matchMode: String(r.match_mode) === 'manual' ? 'manual' : 'auto',
      allocatedBy: String(r.allocated_by || 'system'),
      notes: String(r.notes || ''),
      status: String(r.status) === 'unlinked' ? 'unlinked' : 'active',
      createdAt: String(r.created_at || ''),
    });
    map.set(feeId, list);
  }
  return map;
}

interface ScheduleWindowRow {
  courseKey: string;
  batch: string;
  semester: number;
  firstExamDate: string;
  lastExamDate: string;
  academicYear: string;
}

function addDaysToIsoDate(iso: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return '';
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(dt.getTime())) return '';
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function loadScheduleWindows(): ScheduleWindowRow[] {
  try {
    const rows = db
      .prepare(
        `SELECT course, batch, semester, first_exam_date, last_exam_date, academic_year
         FROM exam_schedules`,
      )
      .all() as unknown as Array<{
      course: string;
      batch: string;
      semester: number;
      first_exam_date: string;
      last_exam_date: string;
      academic_year: string;
    }>;
    return rows
      .map((r) => {
        const cNorm = normProgramme(String(r.course || ''));
        return {
          courseKey: courseKeyOf(cNorm),
          batch: normalizeBatchLabel(String(r.batch || ''), cNorm),
          semester: Number(r.semester) || 0,
          firstExamDate: String(r.first_exam_date || '').trim(),
          lastExamDate: String(r.last_exam_date || '').trim(),
          academicYear: normalizeAcademicYear(String(r.academic_year || '')),
        };
      })
      .filter((s) => s.semester > 0);
  } catch {
    return [];
  }
}

function resolveFeeSemesters(params: {
  row: DbExamFeeRow;
  normCourse: string;
  normBatch: string;
  academicYear: string;
  allocations: ExamFeeAllocationSummary[];
  schedules: ScheduleWindowRow[];
}): {
  semester: number | null;
  semesters: number[];
  semesterSource: 'allocation' | 'schedule' | 'inferred' | 'unknown';
} {
  const { row, normCourse, normBatch, academicYear, allocations, schedules } = params;

  // 1. Direct allocation(s) on this receipt take highest priority
  const allocSems = Array.from(
    new Set(allocations.map((a) => Number(a.semester) || 0).filter((s) => s > 0)),
  ).sort((a, b) => a - b);
  if (allocSems.length > 0) {
    return {
      semester: allocSems[0],
      semesters: allocSems,
      semesterSource: 'allocation',
    };
  }

  // 2. Match exam timetable schedule windows for the same programme & batch
  const cKey = courseKeyOf(normCourse, row.roll_no);
  const receiptDate = String(row.receipt_date || '').trim();
  if (cKey && normBatch) {
    const matchedScheduleSems = new Set<number>();
    for (const s of schedules) {
      if (s.courseKey !== cKey || !s.batch || s.batch !== normBatch) continue;
      if (receiptDate && s.firstExamDate && s.lastExamDate) {
        const winStart = addDaysToIsoDate(s.firstExamDate, -90);
        const winEnd = addDaysToIsoDate(s.lastExamDate, 15);
        if (winStart && winEnd && receiptDate >= winStart && receiptDate <= winEnd) {
          matchedScheduleSems.add(s.semester);
        }
      } else if (academicYear && s.academicYear && s.academicYear === academicYear) {
        matchedScheduleSems.add(s.semester);
      }
    }
    if (matchedScheduleSems.size > 0) {
      const sems = Array.from(matchedScheduleSems).sort((a, b) => a - b);
      return {
        semester: sems[0],
        semesters: sems,
        semesterSource: 'schedule',
      };
    }
  }

  // 3. Infer semester from admission year of batch & receipt date / academic year
  const batchYearMatch = /^(\d{4})/.exec(normBatch);
  if (batchYearMatch) {
    const startYear = Number(batchYearMatch[1]);
    const maxSem = cKey === 'BALLB' ? 10 : 6;
    const dateMatch = /^(\d{4})-(\d{2})/.exec(receiptDate);
    if (dateMatch) {
      const y = Number(dateMatch[1]);
      const m = Number(dateMatch[2]);
      const rawSem = m >= 7 ? (y - startYear) * 2 + 1 : (y - startYear) * 2;
      const clamped = Math.max(1, Math.min(maxSem, rawSem));
      return {
        semester: clamped,
        semesters: [clamped],
        semesterSource: 'inferred',
      };
    }
    const ayMatch = /^(\d{4})/.exec(academicYear);
    if (ayMatch) {
      const ayStart = Number(ayMatch[1]);
      const rawSem = (ayStart - startYear) * 2 + 1;
      const clamped = Math.max(1, Math.min(maxSem, rawSem));
      return {
        semester: clamped,
        semesters: [clamped],
        semesterSource: 'inferred',
      };
    }
  }

  return {
    semester: null,
    semesters: [],
    semesterSource: 'unknown',
  };
}

function mapDbExamFeeRow(
  row: DbExamFeeRow,
  studentMaps: {
    byRegNo: Map<string, ActiveStudentMatchEntry>;
    byId: Map<string, ActiveStudentMatchEntry>;
  },
  allocMap: Map<string, ExamFeeAllocationSummary[]>,
  schedules: ScheduleWindowRow[],
  reviewMap: Map<
    string,
    {
      id: string;
      status: FeeMatchReviewStatus;
      enteredKind: 'register_no' | 'aadhaar' | 'unknown';
      conflictReason: string;
      matchMethod: string;
    }
  >,
): ExamFeeRecord {
  const reviewMeta = reviewMap.get(row.id);
  const stuMatch =
    (row.matched_student_id ? studentMaps.byId.get(row.matched_student_id) : undefined) ||
    studentMaps.byRegNo.get(cleanFeeRollNo(row.roll_no));
  const isMatched = Boolean(stuMatch);
  const safeRollNo = redactAadhaarInString(row.roll_no);
  const isAadhaarRoll =
    reviewMeta?.enteredKind === 'aadhaar' ||
    isMaskedAadhaarFormat(safeRollNo) ||
    isRawTwelveDigitAadhaarCandidate(row.roll_no);
  const rollHintForCourse = isAadhaarRoll ? '' : safeRollNo;
  const normCourse = stuMatch?.course
    ? normProgramme(stuMatch.course, stuMatch.regNo || undefined)
    : row.course
      ? normProgramme(row.course, rollHintForCourse || undefined)
      : '';
  const normBatch = stuMatch?.batch
    ? normalizeBatchLabel(stuMatch.batch, normCourse, stuMatch.regNo || undefined)
    : normalizeBatchLabel(row.batch, normCourse, rollHintForCourse || undefined);

  const amount = Number(row.amount) || 0;
  const allocations = row.deleted_at ? [] : allocMap.get(row.id) || [];
  const allocatedAmount = Number(
    allocations.reduce((sum, a) => sum + (Number(a.allocatedAmount) || 0), 0).toFixed(2),
  );
  const unallocatedAmount = Math.max(0, Number((amount - allocatedAmount).toFixed(2)));
  const isOverpaid = !row.deleted_at && allocatedAmount > 0.009 && unallocatedAmount > 0.009;
  const capture: ExamFeeCaptureMode =
    String(row.capture || '').toLowerCase() === 'resync' ? 'resync' : 'live';
  const academicYear = normalizeAcademicYear(row.academic_year, row.receipt_date);
  const semMeta = resolveFeeSemesters({
    row: { ...row, roll_no: rollHintForCourse },
    normCourse,
    normBatch,
    academicYear,
    allocations,
    schedules,
  });

  const enteredIdentifierKind: 'register_no' | 'aadhaar' | 'unknown' = reviewMeta
    ? reviewMeta.enteredKind
    : isAadhaarRoll
      ? 'aadhaar'
      : safeRollNo
        ? 'register_no'
        : 'unknown';

  const matchStatus: FeeMatchReviewStatus | undefined = reviewMeta
    ? reviewMeta.status
    : isMatched
      ? 'auto_linked'
      : 'unmatched';

  return {
    id: row.id,
    receiptId: row.receipt_id,
    receiptNo: row.receipt_no,
    receiptDate: row.receipt_date,
    academicYear,
    feeHead: row.fee_head,
    feeType: row.fee_type,
    feeTypeNote: String(row.fee_type_note || '') || undefined,
    entryKind: String(row.entry_kind || '') === 'walkin' ? 'walkin' : 'regular',
    amount,
    paymentMode: row.payment_mode,
    paymentRef: row.payment_ref,
    counter: row.counter,
    rollNo: safeRollNo,
    studentName: row.student_name,
    fatherName: row.father_name,
    course: normCourse,
    batch: normBatch,
    feeStudentId: row.fee_student_id,
    matchedStudentId: stuMatch ? stuMatch.id : '',
    matched: isMatched,
    source: row.source,
    capture,
    receivedAt: row.received_at || row.synced_at || row.created_at,
    classification: (row.classification || 'Unallocated') as ExamFeeClassification,
    timingClassification: (row.timing_classification || 'Historical') as ExamFeeTimingClassification,
    classificationReason: row.classification_reason || '',
    historicalOverride: Number(row.historical_override) === 1,
    cleanupBatchId: row.cleanup_batch_id || '',
    allocatedAmount,
    unallocatedAmount,
    isOverpaid,
    allocations,
    semester: semMeta.semester,
    semesters: semMeta.semesters,
    semesterSource: semMeta.semesterSource,
    deletedAt: row.deleted_at ? String(row.deleted_at) : null,
    deletedBy: row.deleted_by || '',
    deleteReason: row.delete_reason || '',
    restoredAt: row.restored_at || '',
    restoredBy: row.restored_by || '',
    matchStatus,
    enteredIdentifierKind,
    matchConflictReason: reviewMeta?.conflictReason || '',
    matchReviewId: reviewMeta?.id || '',
    matchMethod: reviewMeta?.matchMethod || '',
    syncedAt: row.synced_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listExamFeeRecords(opts?: {
  includeDeleted?: boolean;
  feeScope?: 'exam' | 'revaluation' | 'all';
}): { items: ExamFeeRecord[]; deletedCount: number; lastSynced: string | null } {
  const includeDeleted = opts?.includeDeleted === true;
  const scope = opts?.feeScope || 'all';
  const scopeClause =
    scope === 'exam'
      ? "fee_type != 'Revaluation'"
      : scope === 'revaluation'
        ? "fee_type = 'Revaluation'"
        : '1=1';

  const rows = db
    .prepare(
      includeDeleted
        ? `SELECT * FROM exam_fees WHERE ${scopeClause} ORDER BY receipt_date DESC, updated_at DESC`
        : `SELECT * FROM exam_fees WHERE deleted_at IS NULL AND ${scopeClause} ORDER BY receipt_date DESC, updated_at DESC`,
    )
    .all() as unknown as DbExamFeeRow[];
  const delCntRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM exam_fees WHERE deleted_at IS NOT NULL AND ${scopeClause}`)
    .get() as unknown as { cnt: number };
  const deletedCount = Number(delCntRow?.cnt || 0);

  const studentMaps = loadActiveStudentMatchMaps();
  const allocMap = loadActiveAllocationsByFeeId();
  const schedules = loadScheduleWindows();
  const reviewMap = loadFeeMatchReviewMetaMap();
  const items = rows.map((row) =>
    mapDbExamFeeRow(row, studentMaps, allocMap, schedules, reviewMap),
  );
  let lastSynced: string | null = null;
  for (const item of items) {
    const candidate = item.syncedAt || item.updatedAt;
    if (candidate && (!lastSynced || candidate > lastSynced)) {
      lastSynced = candidate;
    }
  }
  return { items, deletedCount, lastSynced };
}

function loadActiveTombstoneLookup(): {
  receiptHeadKeys: Set<string>;
  receiptNos: Set<string>;
  paymentRefs: Set<string>;
} {
  const rows = db
    .prepare(
      `SELECT receipt_id, fee_head, receipt_no, payment_ref
       FROM exam_fee_tombstones
       WHERE active = 1`,
    )
    .all() as unknown as Array<{
      receipt_id: string;
      fee_head: string;
      receipt_no: string;
      payment_ref: string;
    }>;
  const receiptHeadKeys = new Set<string>();
  const receiptNos = new Set<string>();
  const paymentRefs = new Set<string>();
  for (const r of rows) {
    const rid = String(r.receipt_id || '').trim().toLowerCase();
    const fhead = String(r.fee_head || '').trim().toLowerCase();
    if (rid && fhead) receiptHeadKeys.add(`${rid}::${fhead}`);
    const rno = String(r.receipt_no || '').trim().toLowerCase();
    if (rno) receiptNos.add(rno);
    const pref = String(r.payment_ref || '').trim().toLowerCase();
    if (pref) paymentRefs.add(pref);
  }
  return { receiptHeadKeys, receiptNos, paymentRefs };
}

function computeStudentNotificationPaymentState(params: {
  notificationId: string;
  studentId: string;
  excludeFeeIds?: Set<string>;
  ignoreIssuedAck?: boolean;
}): {
  status: 'Paid' | 'Not Paid' | 'Acknowledged';
  feePaid: number;
  feeDue: number;
} {
  const { notificationId, studentId, excludeFeeIds, ignoreIssuedAck = false } = params;
  const regRows = db
    .prepare(
      `SELECT id, fee_due, status
       FROM exam_registrations
       WHERE notification_id = ? AND student_id = ? AND status != 'Withdrawn'`,
    )
    .all(notificationId, studentId) as unknown as Array<{
      id: string;
      fee_due: number;
      status: string;
    }>;

  if (regRows.length === 0) {
    return { status: 'Not Paid', feePaid: 0, feeDue: 0 };
  }

  const activeAllocs = db
    .prepare(
      `SELECT efa.registration_id, efa.exam_fee_id, efa.allocated_amount
       FROM exam_fee_allocations efa
       INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
       WHERE efa.notification_id = ?
         AND efa.student_id = ?
         AND efa.status = 'active'
         AND ef.deleted_at IS NULL
         AND COALESCE(ef.classification, '') != 'Ignored'`,
    )
    .all(notificationId, studentId) as unknown as Array<{
      registration_id: string;
      exam_fee_id: string;
      allocated_amount: number;
    }>;

  const paidByReg = new Map<string, number>();
  for (const a of activeAllocs) {
    if (excludeFeeIds && excludeFeeIds.has(String(a.exam_fee_id))) continue;
    const rid = String(a.registration_id);
    paidByReg.set(
      rid,
      Number(((paidByReg.get(rid) || 0) + (Number(a.allocated_amount) || 0)).toFixed(2)),
    );
  }

  let totalDue = 0;
  let totalPaid = 0;
  let allPaid = true;
  for (const r of regRows) {
    const due = Number(r.fee_due) || 0;
    const paid = paidByReg.get(String(r.id)) || 0;
    totalDue += due;
    totalPaid += paid;
    if (String(r.status) !== 'Exempt') {
      const regPaid = due > 0 ? paid >= due : paid > 0;
      if (!regPaid) allPaid = false;
    }
  }

  totalDue = Number(totalDue.toFixed(2));
  totalPaid = Number(totalPaid.toFixed(2));

  let status: 'Paid' | 'Not Paid' | 'Acknowledged' = allPaid ? 'Paid' : 'Not Paid';
  if (!ignoreIssuedAck && allPaid) {
    const activeAck = db
      .prepare(
        `SELECT id FROM exam_acknowledgements
         WHERE notification_id = ? AND student_id = ? AND status = 'Issued'
         LIMIT 1`,
      )
      .get(notificationId, studentId) as unknown as { id: string } | undefined;
    if (activeAck) {
      status = 'Acknowledged';
    }
  }
  return { status, feePaid: totalPaid, feeDue: totalDue };
}

function buildDeletePreviewInternal(rawIds: string[]): {
  preview: ExamFeeDeletePreview;
  targetFeeRows: DbExamFeeRow[];
  activeAllocRows: Array<Record<string, unknown>>;
  activeRevalAllocRows: Array<Record<string, unknown>>;
  impactedAckRows: Array<Record<string, unknown>>;
  impactedRevalAckRows: Array<Record<string, unknown>>;
  affectedPairs: Array<{
    notificationId: string;
    notificationTitle: string;
    studentId: string;
    rollNo: string;
    fullName: string;
  }>;
} {
  const uniqueIds = Array.from(
    new Set(rawIds.map((id) => truncateStr(id, 120)).filter(Boolean)),
  );
  if (uniqueIds.length === 0) {
    throw new Error('BAD_REQUEST: Select at least one fee receipt to delete.');
  }

  const placeholders = uniqueIds.map(() => '?').join(', ');
  const targetFeeRows = db
    .prepare(`SELECT * FROM exam_fees WHERE id IN (${placeholders})`)
    .all(...uniqueIds) as unknown as DbExamFeeRow[];
  if (targetFeeRows.length === 0) {
    throw new Error('NOT_FOUND: Selected fee receipt(s) not found.');
  }
  const alreadyDeleted = targetFeeRows.filter((r) => Boolean(r.deleted_at));
  if (alreadyDeleted.length > 0) {
    throw new Error(
      `BAD_REQUEST: Receipt ${alreadyDeleted[0].receipt_no || alreadyDeleted[0].receipt_id} is already deleted.`,
    );
  }

  const feeIds = targetFeeRows.map((r) => String(r.id));
  const feeIdSet = new Set(feeIds);
  const feePlaceholders = feeIds.map(() => '?').join(', ');

  const activeAllocRows = db
    .prepare(
      `SELECT efa.*, en.title AS notification_title
       FROM exam_fee_allocations efa
       INNER JOIN exam_notifications en ON en.id = efa.notification_id
       WHERE efa.exam_fee_id IN (${feePlaceholders})
         AND efa.status = 'active'
         AND en.deleted_at IS NULL`,
    )
    .all(...feeIds) as unknown as Array<Record<string, unknown>>;

  const pairMap = new Map<
    string,
    {
      notificationId: string;
      notificationTitle: string;
      studentId: string;
      rollNo: string;
      fullName: string;
    }
  >();

  const studentRows = db
    .prepare('SELECT id, reg_no, admission_no, data_json FROM students WHERE deleted = 0')
    .all() as unknown as Array<{
    id: string;
    reg_no: string | null;
    admission_no: string;
    data_json: string;
  }>;
  const studentMetaById = new Map<string, { regNo: string; admissionNo: string; fullName: string }>();
  const studentIdByRoll = new Map<string, string>();
  for (const sr of studentRows) {
    let fullName = '';
    let admFallback = '';
    try {
      const parsed = JSON.parse(sr.data_json) as { fullName?: string; admissionNo?: string };
      fullName = String(parsed.fullName || '');
      admFallback = String(parsed.admissionNo || '');
    } catch {
      fullName = '';
    }
    const regNo = String(sr.reg_no || '').trim();
    const admissionNo = String(sr.admission_no || admFallback).trim();
    studentMetaById.set(String(sr.id), { regNo, admissionNo, fullName });
    if (regNo) {
      const cr = cleanFeeRollNo(regNo);
      if (cr) studentIdByRoll.set(cr, String(sr.id));
    }
  }

  for (const a of activeAllocRows) {
    const nid = String(a.notification_id);
    const sid = String(a.student_id);
    const meta = studentMetaById.get(sid);
    pairMap.set(`${nid}|${sid}`, {
      notificationId: nid,
      notificationTitle: String(a.notification_title || nid),
      studentId: sid,
      rollNo: meta?.regNo || (meta?.admissionNo ? `${meta.admissionNo} (pending)` : ''),
      fullName: meta?.fullName || '',
    });
  }

  // Also check any Issued acknowledgement referencing deleted receipt numbers or matched students
  const ackMap = new Map<string, Record<string, unknown>>();
  for (const pair of pairMap.values()) {
    const rows = db
      .prepare(
        `SELECT ack.*, en.title AS notification_title
         FROM exam_acknowledgements ack
         INNER JOIN exam_notifications en ON en.id = ack.notification_id
         WHERE ack.notification_id = ? AND ack.student_id = ? AND ack.status = 'Issued' AND en.deleted_at IS NULL`,
      )
      .all(pair.notificationId, pair.studentId) as unknown as Array<Record<string, unknown>>;
    for (const r of rows) {
      ackMap.set(String(r.id), r);
    }
  }

  // Secondary check: Issued ack mentioning deleted receipt_no for same student even if allocation wasn't listed
  const allIssuedAcks = db
    .prepare(
      `SELECT ack.*, en.title AS notification_title
       FROM exam_acknowledgements ack
       INNER JOIN exam_notifications en ON en.id = ack.notification_id
       WHERE ack.status = 'Issued' AND en.deleted_at IS NULL`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  const deletedReceiptNos = new Set(
    targetFeeRows.map((f) => String(f.receipt_no || '').trim()).filter(Boolean),
  );
  const deletedRefs = new Set(
    targetFeeRows.map((f) => String(f.payment_ref || '').trim()).filter(Boolean),
  );
  const feeStudentIds = new Set(
    targetFeeRows
      .map((f) => f.matched_student_id || studentIdByRoll.get(cleanFeeRollNo(f.roll_no)) || '')
      .filter(Boolean),
  );

  for (const ack of allIssuedAcks) {
    const sid = String(ack.student_id || '');
    if (!feeStudentIds.has(sid)) continue;
    let ackRecs: string[] = [];
    let ackTxs: string[] = [];
    try {
      ackRecs = JSON.parse(String(ack.receipt_nos_json || '[]')) as string[];
    } catch {
      ackRecs = [];
    }
    try {
      ackTxs = JSON.parse(String(ack.transaction_ids_json || '[]')) as string[];
    } catch {
      ackTxs = [];
    }
    const touchesReceipt =
      ackRecs.some((r) => deletedReceiptNos.has(String(r).trim())) ||
      ackTxs.some((t) => deletedRefs.has(String(t).trim()));
    if (touchesReceipt) {
      ackMap.set(String(ack.id), ack);
      const nid = String(ack.notification_id);
      if (!pairMap.has(`${nid}|${sid}`)) {
        const meta = studentMetaById.get(sid);
        pairMap.set(`${nid}|${sid}`, {
          notificationId: nid,
          notificationTitle: String(ack.notification_title || nid),
          studentId: sid,
          rollNo: meta?.regNo || String(ack.roll_no || ''),
          fullName: meta?.fullName || '',
        });
      }
    }
  }

  const impactedAckRows = Array.from(ackMap.values());
  const impactedAcknowledgements: ExamFeeDeletePreviewAcknowledgement[] = impactedAckRows.map((a) => {
    const sid = String(a.student_id);
    const meta = studentMetaById.get(sid);
    return {
      acknowledgementId: String(a.id),
      acknowledgementNo: String(a.acknowledgement_no || ''),
      notificationId: String(a.notification_id || ''),
      notificationTitle: String(a.notification_title || ''),
      studentId: sid,
      rollNo: meta?.regNo || String(a.roll_no || ''),
      fullName: meta?.fullName || '',
      issuedAt: String(a.issued_at || ''),
      isPartial: Number(a.is_partial) === 1,
    };
  });

  const affectedPairs = Array.from(pairMap.values());
  const affectedStudents: ExamFeeDeletePreviewStudent[] = affectedPairs.map((pair) => {
    const beforeState = computeStudentNotificationPaymentState({
      notificationId: pair.notificationId,
      studentId: pair.studentId,
    });
    const afterState = computeStudentNotificationPaymentState({
      notificationId: pair.notificationId,
      studentId: pair.studentId,
      excludeFeeIds: feeIdSet,
      ignoreIssuedAck: true,
    });
    return {
      studentId: pair.studentId,
      rollNo: pair.rollNo,
      fullName: pair.fullName,
      notificationId: pair.notificationId,
      notificationTitle: pair.notificationTitle,
      beforeStatus: beforeState.status,
      afterStatus: afterState.status,
      beforeFeePaid: beforeState.feePaid,
      afterFeePaid: afterState.feePaid,
      feeDue: beforeState.feeDue,
    };
  });

  const firstLabel =
    String(targetFeeRows[0].receipt_no || '').trim() ||
    String(targetFeeRows[0].receipt_id || '').trim() ||
    String(targetFeeRows[0].id);
  // Also inspect isolated Revaluation allocations & acknowledgements if Revaluation receipts are among deletions
  const activeRevalAllocRows = db
    .prepare(
      `SELECT rpa.*, en.title AS notification_title
       FROM revaluation_payment_allocations rpa
       INNER JOIN exam_notifications en ON en.id = rpa.notification_id
       WHERE rpa.exam_fee_id IN (${feePlaceholders})
         AND rpa.status = 'active'
         AND en.deleted_at IS NULL`,
    )
    .all(...feeIds) as unknown as Array<Record<string, unknown>>;

  const revalAckMap = new Map<string, Record<string, unknown>>();
  for (const a of activeRevalAllocRows) {
    const rows = db
      .prepare(
        `SELECT ack.*, en.title AS notification_title
         FROM revaluation_acknowledgements ack
         INNER JOIN exam_notifications en ON en.id = ack.notification_id
         WHERE ack.application_id = ? AND ack.status = 'Issued' AND en.deleted_at IS NULL`,
      )
      .all(String(a.application_id)) as unknown as Array<Record<string, unknown>>;
    for (const r of rows) {
      revalAckMap.set(String(r.id), r);
    }
  }
  const impactedRevalAckRows = Array.from(revalAckMap.values());
  for (const ra of impactedRevalAckRows) {
    const sid = String(ra.student_id);
    const meta = studentMetaById.get(sid);
    impactedAcknowledgements.push({
      acknowledgementId: String(ra.id),
      acknowledgementNo: String(ra.acknowledgement_no || ''),
      notificationId: String(ra.notification_id || ''),
      notificationTitle: `${String(ra.notification_title || '')} (Revaluation)`,
      studentId: sid,
      rollNo: meta?.regNo || String(ra.roll_no || ''),
      fullName: meta?.fullName || '',
      issuedAt: String(ra.issued_at || ''),
      isPartial: false,
    });
  }

  const requiresTypedReceiptNo = impactedAcknowledgements.length > 0;
  const expectedConfirmValue =
    targetFeeRows.length === 1 ? firstLabel : `DELETE ${targetFeeRows.length} RECEIPTS`;

  const preview: ExamFeeDeletePreview = {
    receiptCount: targetFeeRows.length,
    receipts: targetFeeRows.map((r) => ({
      id: r.id,
      receiptId: r.receipt_id,
      receiptNo: r.receipt_no,
      receiptDate: r.receipt_date,
      rollNo: r.roll_no,
      studentName: r.student_name,
      feeHead: r.fee_head,
      amount: Number(r.amount) || 0,
      paymentRef: r.payment_ref,
      deletedAt: r.deleted_at ? String(r.deleted_at) : null,
    })),
    affectedAllocationsCount: activeAllocRows.length + activeRevalAllocRows.length,
    affectedStudents,
    impactedAcknowledgements,
    requiresTypedReceiptNo,
    expectedConfirmValue,
  };

  return {
    preview,
    targetFeeRows,
    activeAllocRows,
    activeRevalAllocRows,
    impactedAckRows,
    impactedRevalAckRows,
    affectedPairs,
  };
}

export function previewDeleteExamFees(ids: string[]): ExamFeeDeletePreview {
  return buildDeletePreviewInternal(ids).preview;
}

export function softDeleteExamFees(params: {
  ids: string[];
  reason: string;
  confirmReceiptNo?: string;
  confirmText?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): ExamFeeDeleteResult {
  const cleanReason = truncateStr(params.reason, 250);
  if (!cleanReason) {
    throw new Error('BAD_REQUEST: A mandatory reason is required to delete fee receipt(s).');
  }

  const {
    preview,
    targetFeeRows,
    activeAllocRows,
    activeRevalAllocRows,
    impactedAckRows,
    impactedRevalAckRows,
    affectedPairs,
  } = buildDeletePreviewInternal(params.ids);

  if (preview.requiresTypedReceiptNo) {
    const typed = truncateStr(params.confirmReceiptNo ?? params.confirmText, 120);
    if (typed.toUpperCase() !== preview.expectedConfirmValue.trim().toUpperCase()) {
      throw new Error(
        `BAD_REQUEST: Confirmation required because an Issued acknowledgement is linked. Type "${preview.expectedConfirmValue}" exactly to proceed.`,
      );
    }
  }

  const beforeStudentState = new Map<string, ExamFeeDeletePreviewStudent>();
  for (const st of preview.affectedStudents) {
    beforeStudentState.set(`${st.notificationId}|${st.studentId}`, st);
  }

  const nowIso = new Date().toISOString();
  const receiptLabelsById = new Map<string, string>();
  for (const f of targetFeeRows) {
    receiptLabelsById.set(f.id, f.receipt_no || f.receipt_id || f.id);
  }
  const primaryReceiptLabel =
    targetFeeRows.length === 1
      ? targetFeeRows[0].receipt_no || targetFeeRows[0].receipt_id || targetFeeRows[0].id
      : targetFeeRows.map((f) => f.receipt_no || f.receipt_id).join(', ');

  const voidedAcknowledgements: ExamFeeDeleteResult['voidedAcknowledgements'] = [];
  let unlinkedAllocationsCount = 0;

  runInTransaction(() => {
    const updFee = db.prepare(
      `UPDATE exam_fees
       SET deleted_at = ?, deleted_by = ?, delete_reason = ?, updated_at = ?
       WHERE id = ? AND deleted_at IS NULL`,
    );
    const insTomb = db.prepare(
      `INSERT INTO exam_fee_tombstones (
        id, exam_fee_id, receipt_id, fee_head, receipt_no, payment_ref, roll_no, amount,
        delete_reason, deleted_by, deleted_at, active, restored_at, restored_by, restore_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '', '', '')`,
    );

    for (const f of targetFeeRows) {
      const info = updFee.run(nowIso, params.actor.username, cleanReason, nowIso, f.id);
      if (Number(info.changes) > 0) {
        insTomb.run(
          `tomb_${crypto.randomUUID()}`,
          f.id,
          f.receipt_id,
          f.fee_head,
          f.receipt_no,
          f.payment_ref,
          f.roll_no,
          Number(f.amount) || 0,
          cleanReason,
          params.actor.username,
          nowIso,
        );
      }
    }

    const unlinkStmt = db.prepare(
      `UPDATE exam_fee_allocations
       SET status = 'unlinked',
           unlink_reason = ?,
           unlinked_by = ?,
           unlinked_at = ?,
           updated_at = ?
       WHERE id = ? AND status = 'active'`,
    );
    for (const alloc of activeAllocRows) {
      const rLabel = receiptLabelsById.get(String(alloc.exam_fee_id)) || String(alloc.exam_fee_id);
      const unlinkReason = `Receipt ${rLabel} deleted: ${cleanReason}`.slice(0, 250);
      const uInfo = unlinkStmt.run(
        unlinkReason,
        params.actor.username,
        nowIso,
        nowIso,
        String(alloc.id),
      );
      if (Number(uInfo.changes) > 0) {
        unlinkedAllocationsCount++;
      }
    }

    const voidAckStmt = db.prepare(
      `UPDATE exam_acknowledgements
       SET status = 'Voided',
           voided_by = ?,
           voided_at = ?,
           void_reason = ?
       WHERE id = ? AND status = 'Issued'`,
    );
    const clearRegAckStmt = db.prepare(
      `UPDATE exam_registrations
       SET voided_at = ?,
           voided_by = ?,
           void_reason = ?,
           acknowledgement_no = '',
           verification_token = '',
           updated_at = ?
       WHERE notification_id = ? AND student_id = ?`,
    );

    for (const ack of impactedAckRows) {
      const ackId = String(ack.id);
      const nid = String(ack.notification_id);
      const sid = String(ack.student_id);
      const ackNo = String(ack.acknowledgement_no || '');
      const linkedLabels = Array.from(
        new Set(
          activeAllocRows
            .filter((a) => String(a.notification_id) === nid && String(a.student_id) === sid)
            .map((a) => receiptLabelsById.get(String(a.exam_fee_id)) || String(a.exam_fee_id)),
        ),
      );
      const rLabel = linkedLabels.length > 0 ? linkedLabels.join(', ') : primaryReceiptLabel;
      const voidReason = `Receipt ${rLabel} deleted: ${cleanReason}`.slice(0, 250);

      const vInfo = voidAckStmt.run(params.actor.username, nowIso, voidReason, ackId);
      if (Number(vInfo.changes) > 0) {
        clearRegAckStmt.run(nowIso, params.actor.username, voidReason, nowIso, nid, sid);
        voidedAcknowledgements.push({
          id: ackId,
          acknowledgementNo: ackNo,
          rollNo: String(ack.roll_no || ''),
          studentId: sid,
          notificationId: nid,
          voidReason,
        });
      }
    }

    // Unlink any Revaluation allocations & void impacted Revaluation acknowledgements cleanly
    if (activeRevalAllocRows.length > 0) {
      const unlinkRevalStmt = db.prepare(
        `UPDATE revaluation_payment_allocations
         SET status = 'unlinked',
             unlink_reason = ?,
             unlinked_by = ?,
             unlinked_at = ?,
             updated_at = ?
         WHERE id = ? AND status = 'active'`,
      );
      const voidRevalAckStmt = db.prepare(
        `UPDATE revaluation_acknowledgements
         SET status = 'Voided',
             voided_by = ?,
             voided_at = ?,
             void_reason = ?
         WHERE id = ? AND status = 'Issued'`,
      );
      const impactedAppIds = new Set<string>();
      for (const rAlloc of activeRevalAllocRows) {
        const rLabel =
          receiptLabelsById.get(String(rAlloc.exam_fee_id)) || String(rAlloc.exam_fee_id);
        const uInfo = unlinkRevalStmt.run(
          `Receipt ${rLabel} deleted: ${cleanReason}`.slice(0, 250),
          params.actor.username,
          nowIso,
          nowIso,
          String(rAlloc.id),
        );
        if (Number(uInfo.changes) > 0) unlinkedAllocationsCount++;
        impactedAppIds.add(String(rAlloc.application_id));
      }
      for (const ra of impactedRevalAckRows) {
        const ackId = String(ra.id);
        const vReason = `Receipt ${primaryReceiptLabel} deleted: ${cleanReason}`.slice(0, 250);
        const vInfo = voidRevalAckStmt.run(params.actor.username, nowIso, vReason, ackId);
        if (Number(vInfo.changes) > 0) {
          voidedAcknowledgements.push({
            id: ackId,
            acknowledgementNo: String(ra.acknowledgement_no || ''),
            rollNo: String(ra.roll_no || ''),
            studentId: String(ra.student_id || ''),
            notificationId: String(ra.notification_id || ''),
            voidReason: vReason,
          });
        }
        impactedAppIds.add(String(ra.application_id));
      }
      for (const appId of impactedAppIds) {
        recalculateRevaluationApplicationFromAllocations(appId, nowIso);
      }
    }

    // Recompute affected exam_registrations strictly from remaining active allocations
    const studentsByNotif = new Map<string, Set<string>>();
    for (const pair of affectedPairs) {
      const set = studentsByNotif.get(pair.notificationId) || new Set<string>();
      set.add(pair.studentId);
      studentsByNotif.set(pair.notificationId, set);
    }
    for (const [nid, sSet] of studentsByNotif.entries()) {
      recalculateNotificationRegistrationsFromAllocations(nid, Array.from(sSet), nowIso);
    }

    writeAuditLog({
      actorId: params.actor.id,
      actorUsername: params.actor.username,
      actorRole: params.actor.role,
      action:
        targetFeeRows.length === 1 ? 'EXAM_FEE_RECEIPT_DELETED' : 'EXAM_FEE_RECEIPTS_BULK_DELETED',
      target:
        targetFeeRows.length === 1
          ? primaryReceiptLabel
          : `${targetFeeRows.length} receipt(s)`,
      details: `Soft-deleted ${targetFeeRows.length} receipt(s) [${primaryReceiptLabel}], unlinked ${unlinkedAllocationsCount} allocation(s), voided ${voidedAcknowledgements.length} acknowledgement(s)`,
      before: {
        receipts: preview.receipts,
        affectedStudents: preview.affectedStudents.map((s) => ({
          rollNo: s.rollNo,
          beforeStatus: s.beforeStatus,
          beforeFeePaid: s.beforeFeePaid,
        })),
      },
      after: {
        tombstonedCount: targetFeeRows.length,
        unlinkedAllocationsCount,
        voidedAcknowledgements,
      },
      reason: cleanReason,
      ipAddress: params.ipAddress ?? null,
    });
  });

  try {
    refreshExamFeeClassifications(targetFeeRows.map((f) => f.id));
  } catch {
    // Non-fatal
  }
  const affectedByNotif = new Map<string, Set<string>>();
  for (const pair of affectedPairs) {
    const set = affectedByNotif.get(pair.notificationId) || new Set<string>();
    set.add(pair.studentId);
    affectedByNotif.set(pair.notificationId, set);
  }
  for (const [nid, sSet] of affectedByNotif.entries()) {
    recordNotificationPaymentDelta(nid, Array.from(sSet));
  }
  const deletedStudentIds = targetFeeRows
    .map((f) => f.matched_student_id)
    .filter(Boolean);
  if (deletedStudentIds.length > 0) {
    recordNotificationPaymentDeltaAll(deletedStudentIds);
  }

  const affectedStudents: ExamFeeDeletePreviewStudent[] = affectedPairs.map((pair) => {
    const prev = beforeStudentState.get(`${pair.notificationId}|${pair.studentId}`);
    const nowState = computeStudentNotificationPaymentState({
      notificationId: pair.notificationId,
      studentId: pair.studentId,
    });
    return {
      studentId: pair.studentId,
      rollNo: pair.rollNo,
      fullName: pair.fullName,
      notificationId: pair.notificationId,
      notificationTitle: pair.notificationTitle,
      beforeStatus: prev?.beforeStatus ?? nowState.status,
      afterStatus: nowState.status,
      beforeFeePaid: prev?.beforeFeePaid ?? nowState.feePaid,
      afterFeePaid: nowState.feePaid,
      feeDue: nowState.feeDue,
    };
  });

  publishExamLiveEvent({
    type: 'fee_deleted',
    studentIds: deletedStudentIds,
    feeIds: targetFeeRows.map((f) => f.id),
    count: targetFeeRows.length,
  });

  return {
    deletedCount: targetFeeRows.length,
    tombstonedCount: targetFeeRows.length,
    unlinkedAllocationsCount,
    voidedAcknowledgements,
    affectedStudents,
  };
}

export function restoreExamFee(params: {
  id: string;
  reason: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): ExamFeeRestoreResult {
  const cleanId = truncateStr(params.id, 120);
  const cleanReason = truncateStr(params.reason, 250);
  if (!cleanReason) {
    throw new Error('BAD_REQUEST: A mandatory reason is required to restore a deleted receipt.');
  }

  const row = db
    .prepare('SELECT * FROM exam_fees WHERE id = ?')
    .get(cleanId) as unknown as DbExamFeeRow | undefined;
  if (!row) {
    throw new Error('NOT_FOUND: Fee receipt not found.');
  }
  if (!row.deleted_at) {
    throw new Error('BAD_REQUEST: This fee receipt is not deleted.');
  }

  const nowIso = new Date().toISOString();
  let tombstonesDeactivated = 0;

  runInTransaction(() => {
    db.prepare(
      `UPDATE exam_fees
       SET deleted_at = NULL,
           restored_at = ?,
           restored_by = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(nowIso, params.actor.username, nowIso, cleanId);

    const tInfo = db
      .prepare(
        `UPDATE exam_fee_tombstones
         SET active = 0,
             restored_at = ?,
             restored_by = ?,
             restore_reason = ?
         WHERE active = 1
           AND (exam_fee_id = ? OR (receipt_id = ? AND fee_head = ?))`,
      )
      .run(nowIso, params.actor.username, cleanReason, cleanId, row.receipt_id, row.fee_head);
    tombstonesDeactivated = Number(tInfo.changes) || 0;

    writeAuditLog({
      actorId: params.actor.id,
      actorUsername: params.actor.username,
      actorRole: params.actor.role,
      action: 'EXAM_FEE_RECEIPT_RESTORED',
      target: row.receipt_no || row.receipt_id || cleanId,
      details: `Restored soft-deleted receipt ${row.receipt_no || row.receipt_id} (deactivated ${tombstonesDeactivated} tombstone(s)); previously voided acknowledgements remain Voided.`,
      before: {
        deletedAt: row.deleted_at,
        deletedBy: row.deleted_by,
        deleteReason: row.delete_reason,
      },
      after: {
        restoredAt: nowIso,
        restoredBy: params.actor.username,
        tombstonesDeactivated,
      },
      reason: cleanReason,
      ipAddress: params.ipAddress ?? null,
    });

    const studentMaps = loadActiveStudentMatchMaps();
    const stuMatch =
      (row.matched_student_id ? studentMaps.byId.get(row.matched_student_id) : undefined) ||
      studentMaps.byRegNo.get(cleanFeeRollNo(row.roll_no));
    const matchedStudentIds = stuMatch
      ? [stuMatch.id]
      : row.matched_student_id
        ? [row.matched_student_id]
        : [];
    const openCnt =
      String(row.fee_type || '').toLowerCase() === 'revaluation'
        ? reconcileRevaluationPaymentsForPush({
            feeIds: [cleanId],
            matchedStudentIds,
            actorUsername: params.actor.username,
          })
        : reconcileOpenNotificationsForFeePush({
            feeIds: [cleanId],
            matchedStudentIds,
            actorUsername: params.actor.username,
          });
    if (openCnt === 0) {
      refreshExamFeeClassifications([cleanId]);
    }
  });

  publishExamLiveEvent({
    type: 'fee_restored',
    studentIds: row.matched_student_id ? [row.matched_student_id] : [],
    feeIds: [cleanId],
    count: 1,
  });

  return {
    restoredId: cleanId,
    receiptNo: row.receipt_no || row.receipt_id,
    tombstonesDeactivated,
  };
}

export interface RegisterExamFeeRoutesOptions {
  app: Express;
  requireAuth: (req: Request, res: Response, next: NextFunction) => void;
  requirePermission: (perm: 'canView' | 'canAdd' | 'canEdit' | 'canDelete') => (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => void;
  extractClientIp: (req: Request) => string;
  verifyExamFeeApiKey: (req: Request) => { ok: true } | { ok: false; status: number; error: string };
}

export function registerExamFeeRoutes({
  app,
  requireAuth,
  requirePermission,
  extractClientIp,
  verifyExamFeeApiKey,
}: RegisterExamFeeRoutesOptions): void {
  const requireDeleteOrEdit = (req: Request, res: Response, next: NextFunction): void => {
    const actor = (req as FeeAuthRequest).authUser;
    if (!actor) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    if (
      actor.role === 'super_admin' ||
      actor.permissions.canDelete ||
      actor.permissions.canEdit
    ) {
      next();
      return;
    }
    res.status(403).json({ ok: false, error: 'Delete or edit permission required for receipt deletion.' });
  };

  app.options('/api/exam-fees', (req: Request, res: Response) => {
    applyFeeCounterCors(req, res);
    res.status(204).end();
  });

  app.post('/api/exam-fees', (req: Request, res: Response) => {
    applyFeeCounterCors(req, res);
    const authCheck = verifyExamFeeApiKey(req);
    if (!authCheck.ok) {
      res.status(authCheck.status).json({ ok: false, error: authCheck.error });
      return;
    }

    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ ok: false, error: 'Request body must be a JSON object.' });
      return;
    }

    const source = truncateStr(body.source || 'fee-counter', 40) || 'fee-counter';
    const topCaptureRaw = truncateStr(body.capture, 20).toLowerCase();
    const defaultCapture: ExamFeeCaptureMode = topCaptureRaw === 'resync' ? 'resync' : 'live';
    if (!Array.isArray(body.items)) {
      res.status(400).json({ ok: false, error: 'Body field "items" must be an array.' });
      return;
    }
    if (body.items.length > 500) {
      res.status(400).json({ ok: false, error: 'Batch size exceeds 500 items per request.' });
      return;
    }

    try {
      const pushStartMs = performance.now();
      const tombstones = loadActiveTombstoneLookup();
      const prefs = getAutomationSettings().prefs;
      const autoLinkNameThreshold =
        prefs.autoLinkNameThreshold ?? DEFAULT_AUTO_LINK_NAME_THRESHOLD;
      const walkinExactNameThreshold =
        prefs.walkinExactNameThreshold ?? DEFAULT_WALKIN_EXACT_NAME_THRESHOLD;
      const walkinConflictNameThreshold =
        prefs.walkinConflictNameThreshold ?? DEFAULT_WALKIN_CONFLICT_NAME_THRESHOLD;
      const walkinTypoNameThreshold =
        prefs.walkinTypoNameThreshold ?? DEFAULT_WALKIN_TYPO_NAME_THRESHOLD;

      const nowIso = new Date().toISOString();
      let ignored = 0;
      let tombstoneIgnored = 0;
      let invalid = 0;
      let unmatched = 0;
      let autoLinkedAadhaar = 0;
      let pendingReviewCount = 0;
      let conflictCount = 0;
      let feeTypeOverriddenCount = 0;

      const results: ExamFeePushItemResult[] = [];

      const isSyntheticReceiptId = (rid: string): boolean =>
        !rid || rid.startsWith('wk:') || rid.startsWith('rno_');
      const normalizeCompareName = (s: string): string =>
        String(s || '')
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, ' ')
          .trim();

      interface ExistingFeeMatchRow {
        id: string;
        receipt_id: string;
        receipt_no: string;
        receipt_date: string;
        academic_year: string;
        fee_head: string;
        fee_type: string;
        fee_type_note: string;
        entry_kind: string;
        amount: number;
        payment_mode: string;
        payment_ref: string;
        counter: string;
        roll_no: string;
        student_name: string;
        father_name: string;
        course: string;
        batch: string;
        fee_student_id: string;
        matched_student_id: string;
        matched: number;
        capture: string;
        semester_hint: number | null;
      }

      const candidateReceiptIds = new Set<string>();
      const candidateReceiptNosLower = new Set<string>();
      for (const rawItem of body.items) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
        const it = rawItem as Record<string, unknown>;
        const rNo = truncateStr(it.receipt_no, 64);
        const rId = truncateStr(it.receipt_id, 64);
        const cName = truncateStr(it.counter, 60);
        const headRaw = truncateStr(it.fee_head, 60).replace(/\s+/g, ' ');
        const headSpec = VALID_EXAM_FEE_HEAD_MAP.get(headRaw.toLowerCase());
        if (rId) candidateReceiptIds.add(rId);
        if (rNo) {
          candidateReceiptNosLower.add(rNo.trim().toLowerCase());
          if (headSpec) {
            candidateReceiptIds.add(
              `wk:${rNo.toLowerCase()}::${cName.toLowerCase()}::${headSpec.head.toLowerCase()}`.slice(0, 160),
            );
          }
        }
      }

      const existingByReceiptHead = new Map<string, ExistingFeeMatchRow>();
      const existingByNoHeadCounter = new Map<string, ExistingFeeMatchRow>();
      const existingRowsByReceiptNo = new Map<string, ExistingFeeMatchRow[]>();
      const recordedRowIds = new Set<string>();
      const recordExistingFeeRow = (er: ExistingFeeMatchRow): void => {
        existingByReceiptHead.set(
          `${String(er.receipt_id || '').toLowerCase()}::${String(er.fee_head || '').toLowerCase()}`,
          er,
        );
        const rNoLower = String(er.receipt_no || '').trim().toLowerCase();
        existingByNoHeadCounter.set(
          `${rNoLower}::${String(er.fee_head || '').trim().toLowerCase()}::${String(er.counter || '').trim().toLowerCase()}`,
          er,
        );
        if (rNoLower && !recordedRowIds.has(er.id)) {
          recordedRowIds.add(er.id);
          const list = existingRowsByReceiptNo.get(rNoLower) || [];
          list.push(er);
          existingRowsByReceiptNo.set(rNoLower, list);
        }
      };

      const candIdsList = Array.from(candidateReceiptIds);
      if (candIdsList.length > 0) {
        const idPh = candIdsList.map(() => '?').join(', ');
        const rowsById = db
          .prepare(
            `SELECT id, receipt_id, receipt_no, receipt_date, academic_year,
                    fee_head, fee_type, fee_type_note, entry_kind, amount, payment_mode, payment_ref,
                    counter, roll_no, student_name, father_name, course, batch,
                    fee_student_id, matched_student_id, matched, capture, semester_hint
             FROM exam_fees
             WHERE deleted_at IS NULL AND receipt_id IN (${idPh})`,
          )
          .all(...candIdsList) as unknown as ExistingFeeMatchRow[];
        for (const er of rowsById) recordExistingFeeRow(er);
      }

      const candNosList = Array.from(candidateReceiptNosLower);
      if (candNosList.length > 0) {
        const noPh = candNosList.map(() => '?').join(', ');
        const rowsByNo = db
          .prepare(
            `SELECT id, receipt_id, receipt_no, receipt_date, academic_year,
                    fee_head, fee_type, fee_type_note, entry_kind, amount, payment_mode, payment_ref,
                    counter, roll_no, student_name, father_name, course, batch,
                    fee_student_id, matched_student_id, matched, capture, semester_hint
             FROM exam_fees
             WHERE deleted_at IS NULL AND LOWER(TRIM(receipt_no)) IN (${noPh})`,
          )
          .all(...candNosList) as unknown as ExistingFeeMatchRow[];
        for (const er of rowsByNo) recordExistingFeeRow(er);
      }

      let lazyActiveStudents: Map<string, ActiveCandidateMeta> | null = null;
      const getActiveStudentsById = (): Map<string, ActiveCandidateMeta> => {
        if (!lazyActiveStudents) {
          lazyActiveStudents = loadActiveStudentMetaMap();
        }
        return lazyActiveStudents;
      };

      interface PreparedFeeRow {
        id: string;
        receiptId: string;
        receiptNo: string;
        receiptDate: string;
        academicYear: string;
        feeHead: ExamFeeHead;
        feeType: ExamFeeType;
        feeTypeNote: string;
        entryKind: 'regular' | 'walkin';
        amount: number;
        paymentMode: string;
        paymentRef: string;
        counter: string;
        rollNo: string;
        studentName: string;
        fatherName: string;
        course: string;
        batch: string;
        feeStudentId: string;
        matchedStudentId: string;
        matched: number;
        capture: ExamFeeCaptureMode;
        semesterHint: number | null;
        resolution: RollResolutionResult;
        isWalkinTypoAuto: boolean;
      }

      interface ParsedIncomingCandidate {
        resultIndex: number;
        receiptNo: string;
        receiptNoLower: string;
        receiptDate: string;
        academicYear: string;
        headSpec: { head: ExamFeeHead; defaultType: ExamFeeType };
        feeType: ExamFeeType;
        feeTypeNote: string;
        entryKind: 'regular' | 'walkin';
        amount: number;
        paymentMode: string;
        paymentRef: string;
        counter: string;
        rawReceiptId: string;
        incomingReceiptId: string;
        hasRealReceiptId: boolean;
        batchDedupKey: string;
        studentName: string;
        fatherName: string;
        feeStudentId: string;
        capture: ExamFeeCaptureMode;
        semesterHint: number | null;
        resolution: RollResolutionResult;
        exactIdHeadRow: ExistingFeeMatchRow | undefined;
        noHeadCounterRow: ExistingFeeMatchRow | undefined;
      }

      interface SupersededFeeEntry {
        oldRow: ExistingFeeMatchRow;
        reason: string;
        supersededByReceiptNo: string;
        supersededByReceiptId: string;
        supersededByStudentId: string;
        clearReceiptIdCollision: boolean;
      }

      const parsedCandidates: ParsedIncomingCandidate[] = [];
      const batchSeenKeys = new Set<string>();

      for (const rawItem of body.items) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
          invalid++;
          results.push({
            receipt_no: '',
            fee_head: '',
            status: 'invalid',
            reason: 'Malformed item payload.',
          });
          continue;
        }

        const item = rawItem as Record<string, unknown>;
        const receiptNo = truncateStr(item.receipt_no, 64);
        const headRaw = truncateStr(item.fee_head, 60).replace(/\s+/g, ' ');
        const headSpec = VALID_EXAM_FEE_HEAD_MAP.get(headRaw.toLowerCase());
        if (!headSpec) {
          invalid++;
          results.push({
            receipt_no: receiptNo,
            fee_head: headRaw,
            status: 'invalid',
            reason: 'Untracked fee head.',
          });
          continue;
        }

        if (!receiptNo) {
          invalid++;
          results.push({
            receipt_no: '',
            fee_head: headSpec.head,
            status: 'invalid',
            reason: 'Missing receipt_no.',
          });
          continue;
        }

        const parsedAmount = Number(item.amount);
        if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
          invalid++;
          results.push({
            receipt_no: receiptNo,
            fee_head: headSpec.head,
            status: 'invalid',
            reason: 'Amount must be greater than 0.',
          });
          continue;
        }
        const amount = Number(parsedAmount.toFixed(2));

        const receiptDate = normalizeFeeDateIso(item.receipt_date);
        if (!receiptDate) {
          invalid++;
          results.push({
            receipt_no: receiptNo,
            fee_head: headSpec.head,
            status: 'invalid',
            reason: 'Invalid or missing receipt_date.',
          });
          continue;
        }

        const rawRollInput = truncateStr(item.roll_no, 32).replace(/\s+/g, '');
        const rawAadhaarInput = truncateStr(
          item.aadhaar_no ?? item.aadhaarNo ?? item.aadhaar,
          32,
        ).replace(/\s+/g, '');
        if (!rawRollInput && !rawAadhaarInput) {
          invalid++;
          results.push({
            receipt_no: receiptNo,
            fee_head: headSpec.head,
            status: 'invalid',
            reason: 'Either roll_no or aadhaar_no is required.',
          });
          continue;
        }

        const counter = truncateStr(item.counter, 60);
        const rawReceiptId = truncateStr(item.receipt_id, 64);
        const syntheticReceiptId = `wk:${receiptNo.toLowerCase()}::${counter.toLowerCase()}::${headSpec.head.toLowerCase()}`.slice(
          0,
          160,
        );
        const incomingReceiptId = rawReceiptId || syntheticReceiptId;
        const hasRealReceiptId = Boolean(rawReceiptId && !isSyntheticReceiptId(rawReceiptId));
        const paymentRef = truncateStr(item.payment_ref, 120);

        const tombComposite = `${incomingReceiptId.toLowerCase()}::${headSpec.head.toLowerCase()}`;
        const tombLegacyNo = `rno_${receiptNo.toLowerCase()}::${headSpec.head.toLowerCase()}`;
        const isTombstoned =
          tombstones.receiptHeadKeys.has(tombComposite) ||
          (rawReceiptId
            ? tombstones.receiptHeadKeys.has(
                `${rawReceiptId.toLowerCase()}::${headSpec.head.toLowerCase()}`,
              )
            : false) ||
          (!hasRealReceiptId &&
            (tombstones.receiptHeadKeys.has(tombLegacyNo) ||
              Boolean(receiptNo && tombstones.receiptNos.has(receiptNo.toLowerCase())) ||
              Boolean(paymentRef && tombstones.paymentRefs.has(paymentRef.toLowerCase()))));

        if (isTombstoned) {
          ignored++;
          tombstoneIgnored++;
          results.push({
            receipt_no: receiptNo,
            fee_head: headSpec.head,
            status: 'duplicate_ignored',
            reason: 'Deleted receipt ignored (tombstone active).',
          });
          continue;
        }

        const entryKindRaw = truncateStr(item.entry_kind ?? item.entryKind, 20).toLowerCase();
        const entryKind: 'regular' | 'walkin' =
          entryKindRaw === 'walkin' || (!rawRollInput && Boolean(rawAadhaarInput))
            ? 'walkin'
            : 'regular';

        const academicYear = normalizeAcademicYear(truncateStr(item.academic_year, 24), receiptDate);
        const rawFeeTypeTrimmed = truncateStr(item.fee_type, 24);
        const feeType: ExamFeeType = headSpec.defaultType;
        const feeTypeNote =
          rawFeeTypeTrimmed && rawFeeTypeTrimmed.toLowerCase() !== feeType.toLowerCase()
            ? `Fee type overridden from "${rawFeeTypeTrimmed}" to "${feeType}" based on fee head "${headSpec.head}".`
            : '';
        if (feeTypeNote) {
          feeTypeOverriddenCount++;
        }

        const itemCaptureRaw = truncateStr(item.capture, 20).toLowerCase();
        const capture: ExamFeeCaptureMode =
          itemCaptureRaw === 'resync'
            ? 'resync'
            : itemCaptureRaw === 'live'
              ? 'live'
              : defaultCapture;

        const studentName = truncateStr(item.student_name, 120);
        const fatherName = truncateStr(item.father_name, 120);
        const rawCourse = truncateStr(item.course, 80);
        const rawBatch = truncateStr(item.batch, 32);
        const paymentMode = truncateStr(item.payment_mode, 40);
        const feeStudentId = truncateStr(item.fee_student_id, 40);
        const rawSemHint = Number(item.semester_hint ?? item.semesterHint ?? item.semester);
        const semesterHint =
          Number.isInteger(rawSemHint) && rawSemHint >= 1 && rawSemHint <= 10 ? rawSemHint : null;

        const receiptNoLower = receiptNo.trim().toLowerCase();
        const batchDedupKey = `${receiptNoLower}::${headSpec.head.toLowerCase()}::${counter.trim().toLowerCase()}`;
        const batchIdKey = `${incomingReceiptId.toLowerCase()}::${headSpec.head.toLowerCase()}`;
        if (batchSeenKeys.has(batchIdKey) || batchSeenKeys.has(batchDedupKey)) {
          ignored++;
          results.push({
            receipt_no: receiptNo,
            fee_head: headSpec.head,
            status: 'duplicate_ignored',
            reason: 'Duplicate item inside same request batch ignored.',
          });
          continue;
        }
        batchSeenKeys.add(batchIdKey);
        batchSeenKeys.add(batchDedupKey);

        const resolution = resolveIncomingRollNo({
          rollNo: rawRollInput,
          aadhaarNo: rawAadhaarInput,
          entryKind,
          studentName,
          fatherName,
          course: rawCourse,
          batch: rawBatch,
          autoLinkNameThreshold,
          walkinExactNameThreshold,
          walkinConflictNameThreshold,
          walkinTypoNameThreshold,
          getActiveStudentsById,
        });

        const exactIdHeadRow =
          (rawReceiptId
            ? existingByReceiptHead.get(
                `${rawReceiptId.toLowerCase()}::${headSpec.head.toLowerCase()}`,
              )
            : undefined) ||
          existingByReceiptHead.get(
            `${incomingReceiptId.toLowerCase()}::${headSpec.head.toLowerCase()}`,
          );
        const noHeadCounterRow = existingByNoHeadCounter.get(batchDedupKey);

        const resultIndex = results.length;
        results.push({
          receipt_no: receiptNo,
          fee_head: headSpec.head,
          status: 'linked',
          reason: '',
        });

        parsedCandidates.push({
          resultIndex,
          receiptNo,
          receiptNoLower,
          receiptDate,
          academicYear,
          headSpec,
          feeType,
          feeTypeNote,
          entryKind,
          amount,
          paymentMode,
          paymentRef,
          counter,
          rawReceiptId,
          incomingReceiptId,
          hasRealReceiptId,
          batchDedupKey,
          studentName,
          fatherName,
          feeStudentId,
          capture,
          semesterHint,
          resolution,
          exactIdHeadRow,
          noHeadCounterRow,
        });
      }

      const supersededRowsMap = new Map<string, SupersededFeeEntry>();
      const reissueTriggeredForNos = new Set<string>();
      const matchedInPlaceRowIds = new Set<string>();
      const parsedByReceiptNo = new Map<string, ParsedIncomingCandidate[]>();
      const toUpsert = new Map<string, PreparedFeeRow>();

      for (const p of parsedCandidates) {
        const list = parsedByReceiptNo.get(p.receiptNoLower) || [];
        list.push(p);
        parsedByReceiptNo.set(p.receiptNoLower, list);

        let isUpgradingSyntheticId = false;
        let existingRow: ExistingFeeMatchRow | undefined = p.exactIdHeadRow;

        if (!existingRow && p.noHeadCounterRow) {
          const old = p.noHeadCounterRow;
          const sameStudentOrUnresolved =
            !old.matched_student_id ||
            !p.resolution.matchedStudentId ||
            old.matched_student_id === p.resolution.matchedStudentId;
          const sameNameOrEmpty =
            !old.student_name ||
            !p.studentName ||
            normalizeCompareName(old.student_name) === normalizeCompareName(p.studentName);

          isUpgradingSyntheticId = Boolean(
            p.hasRealReceiptId &&
              isSyntheticReceiptId(old.receipt_id) &&
              old.receipt_id !== p.rawReceiptId &&
              sameStudentOrUnresolved &&
              sameNameOrEmpty,
          );

          if (!isUpgradingSyntheticId) {
            const diffRealReceiptId = Boolean(
              p.hasRealReceiptId && old.receipt_id.toLowerCase() !== p.rawReceiptId.toLowerCase(),
            );
            const diffMatchedStudent = Boolean(
              (old.matched_student_id &&
                p.resolution.matchedStudentId &&
                old.matched_student_id !== p.resolution.matchedStudentId) ||
                (old.matched_student_id && !p.resolution.matchedStudentId),
            );
            const diffStudentName = Boolean(
              old.student_name &&
                p.studentName &&
                normalizeCompareName(old.student_name) !== normalizeCompareName(p.studentName) &&
                (diffRealReceiptId || isSyntheticReceiptId(old.receipt_id)),
            );

            if (diffRealReceiptId || diffMatchedStudent || diffStudentName) {
              const supReason = `Superseded by reissued bill ${p.receiptNo} (${p.incomingReceiptId})`;
              supersededRowsMap.set(old.id, {
                oldRow: old,
                reason: supReason,
                supersededByReceiptNo: p.receiptNo,
                supersededByReceiptId: p.incomingReceiptId,
                supersededByStudentId: p.resolution.matchedStudentId || '',
                clearReceiptIdCollision:
                  old.receipt_id.toLowerCase() === p.incomingReceiptId.toLowerCase() &&
                  old.fee_head.toLowerCase() === p.headSpec.head.toLowerCase(),
              });
              reissueTriggeredForNos.add(p.receiptNoLower);
            } else {
              existingRow = old;
            }
          } else {
            existingRow = old;
          }
        }

        if (existingRow) {
          matchedInPlaceRowIds.add(existingRow.id);
        }

        if (existingRow && !isUpgradingSyntheticId) {
          const sameReceiptId =
            !p.rawReceiptId ||
            existingRow.receipt_id.toLowerCase() === p.rawReceiptId.toLowerCase();
          const samePayload =
            sameReceiptId &&
            existingRow.receipt_no === p.receiptNo &&
            existingRow.receipt_date === p.receiptDate &&
            existingRow.academic_year === p.academicYear &&
            existingRow.fee_type === p.feeType &&
            String(existingRow.fee_type_note || '') === p.feeTypeNote &&
            Math.abs(Number(existingRow.amount) - p.amount) < 0.005 &&
            existingRow.payment_mode === p.paymentMode &&
            existingRow.payment_ref === p.paymentRef &&
            existingRow.counter === p.counter &&
            existingRow.roll_no === p.resolution.storedRollNo &&
            existingRow.student_name === p.studentName &&
            existingRow.father_name === p.fatherName &&
            (existingRow.entry_kind || 'regular') === p.entryKind &&
            existingRow.capture === p.capture &&
            (existingRow.semester_hint ?? null) === p.semesterHint;

          if (samePayload) {
            ignored++;
            results[p.resultIndex] = {
              receipt_no: p.receiptNo,
              fee_head: p.headSpec.head,
              status: 'duplicate_ignored',
              reason: 'Duplicate receipt ignored (already recorded).',
            };
            continue;
          }
        }

        const effectiveReceiptId = existingRow
          ? isUpgradingSyntheticId
            ? p.rawReceiptId
            : existingRow.receipt_id || p.incomingReceiptId
          : p.incomingReceiptId;
        const compositeKey = `${effectiveReceiptId}::${p.headSpec.head}`;
        const hashedRowId = `ef_${crypto.createHash('sha256').update(compositeKey).digest('hex').slice(0, 24)}`;
        const rowId = existingRow?.id
          ? existingRow.id
          : supersededRowsMap.has(hashedRowId)
            ? `ef_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
            : hashedRowId;

        const isWalkinTypoAuto =
          p.entryKind === 'walkin' &&
          p.resolution.matched &&
          p.resolution.matchMethod === 'aadhaar_typo_auto';

        if (!p.resolution.matched) unmatched++;
        if (p.resolution.enteredKind === 'aadhaar') {
          if (p.resolution.matched) autoLinkedAadhaar++;
          else if (p.resolution.reviewStatus === 'conflict') conflictCount++;
          else if (p.resolution.reviewStatus === 'pending_review') pendingReviewCount++;
        }

        let itemStatus: ExamFeePushItemResult['status'];
        let itemReason: string;
        if (isWalkinTypoAuto) {
          itemStatus = 'auto_linked_corrected';
          itemReason = 'Auto-linked with 1-digit Aadhaar typo correction.';
        } else if (p.resolution.matched) {
          itemStatus = 'linked';
          itemReason = 'Linked to existing student record.';
        } else if (p.resolution.reviewStatus === 'conflict') {
          itemStatus = 'conflict';
          itemReason = 'Name mismatch against Aadhaar record; flagged for conflict review.';
        } else if (p.resolution.reviewStatus === 'pending_review') {
          itemStatus = 'review';
          itemReason = 'Queued for manual match review.';
        } else {
          itemStatus = 'unmatched';
          itemReason = 'No matching student record found; stored as unmatched.';
        }

        if (p.feeTypeNote) {
          itemReason = `${itemReason} ${p.feeTypeNote}`;
        }

        const itemRes: ExamFeePushItemResult = {
          receipt_no: p.receiptNo,
          fee_head: p.headSpec.head,
          status: itemStatus,
          reason: itemReason,
        };
        if (p.feeTypeNote) {
          itemRes.fee_type_note = p.feeTypeNote;
        }
        results[p.resultIndex] = itemRes;

        toUpsert.set(rowId, {
          id: rowId,
          receiptId: effectiveReceiptId,
          receiptNo: p.receiptNo,
          receiptDate: p.receiptDate,
          academicYear: p.academicYear,
          feeHead: p.headSpec.head,
          feeType: p.feeType,
          feeTypeNote: p.feeTypeNote,
          entryKind: p.entryKind,
          amount: p.amount,
          paymentMode: p.paymentMode,
          paymentRef: p.paymentRef,
          counter: p.counter,
          rollNo: p.resolution.storedRollNo,
          studentName: p.studentName,
          fatherName: p.fatherName,
          course: p.resolution.resolvedCourse,
          batch: p.resolution.resolvedBatch,
          feeStudentId: p.feeStudentId,
          matchedStudentId: p.resolution.matchedStudentId,
          matched: p.resolution.matched ? 1 : 0,
          capture: p.capture,
          semesterHint: p.semesterHint,
          resolution: p.resolution,
          isWalkinTypoAuto,
        });
      }

      // Second pass: catch stale sibling head rows on the same receipt_no when a bill was reissued
      // for a different student or replaced under a new receipt_id (without touching normal multi-line sibling lines).
      for (const [receiptNoLower, itemsForNo] of parsedByReceiptNo.entries()) {
        const dbRowsForNo = existingRowsByReceiptNo.get(receiptNoLower) || [];
        if (dbRowsForNo.length === 0) continue;

        const incomingIdsForNo = new Set(itemsForNo.map((x) => x.incomingReceiptId.toLowerCase()));
        const incomingRealIdsForNo = new Set(
          itemsForNo.filter((x) => x.hasRealReceiptId).map((x) => x.rawReceiptId.toLowerCase()),
        );
        const incomingStudentIdsForNo = new Set(
          itemsForNo.map((x) => x.resolution.matchedStudentId).filter(Boolean),
        );
        const incomingNamesForNo = new Set(
          itemsForNo.map((x) => normalizeCompareName(x.studentName)).filter(Boolean),
        );
        const anyReissueOnNo = reissueTriggeredForNos.has(receiptNoLower);
        const primaryNewItem = itemsForNo[itemsForNo.length - 1];

        for (const oldRow of dbRowsForNo) {
          if (supersededRowsMap.has(oldRow.id) || matchedInPlaceRowIds.has(oldRow.id)) continue;
          if (incomingIdsForNo.has(String(oldRow.receipt_id || '').toLowerCase())) continue;

          const studentMismatch = Boolean(
            oldRow.matched_student_id &&
              incomingStudentIdsForNo.size > 0 &&
              !incomingStudentIdsForNo.has(oldRow.matched_student_id),
          );
          const nameMismatch = Boolean(
            oldRow.student_name &&
              incomingNamesForNo.size > 0 &&
              !incomingNamesForNo.has(normalizeCompareName(oldRow.student_name)) &&
              (anyReissueOnNo || incomingRealIdsForNo.size > 0),
          );
          const droppedOldHead = Boolean(
            anyReissueOnNo &&
              !isSyntheticReceiptId(oldRow.receipt_id) &&
              incomingRealIdsForNo.size > 0 &&
              !incomingRealIdsForNo.has(oldRow.receipt_id.toLowerCase()),
          );

          if (studentMismatch || nameMismatch || droppedOldHead) {
            supersededRowsMap.set(oldRow.id, {
              oldRow,
              reason: `Superseded by reissued bill ${primaryNewItem.receiptNo} (${primaryNewItem.incomingReceiptId})`,
              supersededByReceiptNo: primaryNewItem.receiptNo,
              supersededByReceiptId: primaryNewItem.incomingReceiptId,
              supersededByStudentId: primaryNewItem.resolution.matchedStudentId || '',
              clearReceiptIdCollision: false,
            });
          }
        }
      }

      let reconciledNotifications = 0;
      const supersededOldStudentIds = new Set<string>();
      const impactedRevalAppIdsFromSupersede = new Set<string>();
      const impactedExamPairsFromSupersede = new Map<string, { notificationId: string; studentId: string }>();

      if (toUpsert.size > 0 || tombstoneIgnored > 0 || supersededRowsMap.size > 0) {
        const upsertStmt = db.prepare(`
          INSERT INTO exam_fees (
            id, receipt_id, receipt_no, receipt_date, academic_year,
            fee_head, fee_type, fee_type_note, entry_kind, amount, payment_mode, payment_ref,
            counter, roll_no, student_name, father_name, course,
            batch, fee_student_id, matched_student_id, matched, source,
            capture, semester_hint, received_at, synced_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            receipt_id = excluded.receipt_id,
            receipt_no = excluded.receipt_no,
            receipt_date = excluded.receipt_date,
            academic_year = excluded.academic_year,
            fee_head = excluded.fee_head,
            fee_type = excluded.fee_type,
            fee_type_note = excluded.fee_type_note,
            entry_kind = excluded.entry_kind,
            amount = excluded.amount,
            payment_mode = excluded.payment_mode,
            payment_ref = excluded.payment_ref,
            counter = excluded.counter,
            roll_no = excluded.roll_no,
            student_name = excluded.student_name,
            father_name = excluded.father_name,
            course = excluded.course,
            batch = excluded.batch,
            fee_student_id = excluded.fee_student_id,
            matched_student_id = CASE
              WHEN exam_fees.matched = 1 AND exam_fees.matched_student_id != '' AND excluded.matched = 0 THEN exam_fees.matched_student_id
              ELSE excluded.matched_student_id
            END,
            matched = CASE
              WHEN exam_fees.matched = 1 AND exam_fees.matched_student_id != '' AND excluded.matched = 0 THEN 1
              ELSE excluded.matched
            END,
            source = excluded.source,
            capture = CASE
              WHEN excluded.capture = 'resync' THEN 'resync'
              ELSE exam_fees.capture
            END,
            semester_hint = COALESCE(excluded.semester_hint, exam_fees.semester_hint),
            received_at = CASE
              WHEN exam_fees.received_at != '' THEN exam_fees.received_at
              ELSE excluded.received_at
            END,
            synced_at = excluded.synced_at,
            updated_at = excluded.updated_at
        `);

        runInTransaction(() => {
          // 1. Automatically soft-delete, tombstone by old receipt_id, unlink allocations, and void dependent acks for superseded bills
          if (supersededRowsMap.size > 0) {
            const softDelSupersededStmt = db.prepare(
              `UPDATE exam_fees
               SET deleted_at = ?,
                   deleted_by = ?,
                   delete_reason = ?,
                   classification = 'Ignored',
                   receipt_id = CASE WHEN ? = 1 THEN ? ELSE receipt_id END,
                   updated_at = ?
               WHERE id = ? AND deleted_at IS NULL`,
            );
            const insTombSuperseded = db.prepare(
              `INSERT INTO exam_fee_tombstones (
                id, exam_fee_id, receipt_id, fee_head, receipt_no, payment_ref, roll_no, amount,
                delete_reason, deleted_by, deleted_at, active, restored_at, restored_by, restore_reason
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '', '', '')`,
            );

            for (const sup of supersededRowsMap.values()) {
              const old = sup.oldRow;
              if (old.matched_student_id) supersededOldStudentIds.add(old.matched_student_id);
              const safeReplacedReceiptId = `${old.receipt_id}#sup#${old.id.slice(-6)}`.slice(0, 160);
              const delInfo = softDelSupersededStmt.run(
                nowIso,
                source,
                truncateStr(sup.reason, 250),
                sup.clearReceiptIdCollision ? 1 : 0,
                safeReplacedReceiptId,
                nowIso,
                old.id,
              );
              if (Number(delInfo.changes) > 0) {
                insTombSuperseded.run(
                  `tomb_${crypto.randomUUID()}`,
                  old.id,
                  old.receipt_id,
                  old.fee_head,
                  old.receipt_no,
                  old.payment_ref,
                  old.roll_no,
                  Number(old.amount) || 0,
                  truncateStr(sup.reason, 250),
                  source,
                  nowIso,
                );
              }

              const activeAllocs = db
                .prepare(
                  `SELECT id, notification_id, student_id
                   FROM exam_fee_allocations
                   WHERE exam_fee_id = ? AND status = 'active'`,
                )
                .all(old.id) as unknown as Array<{
                id: string;
                notification_id: string;
                student_id: string;
              }>;

              if (activeAllocs.length > 0) {
                db.prepare(
                  `UPDATE exam_fee_allocations
                   SET status = 'unlinked',
                       unlink_reason = ?,
                       unlinked_by = ?,
                       unlinked_at = ?,
                       updated_at = ?
                   WHERE exam_fee_id = ? AND status = 'active'`,
                ).run(truncateStr(sup.reason, 250), source, nowIso, nowIso, old.id);

                for (const al of activeAllocs) {
                  supersededOldStudentIds.add(String(al.student_id));
                  impactedExamPairsFromSupersede.set(`${al.notification_id}|${al.student_id}`, {
                    notificationId: String(al.notification_id),
                    studentId: String(al.student_id),
                  });
                  const vAck = db
                    .prepare(
                      `UPDATE exam_acknowledgements
                       SET status = 'Voided',
                           voided_by = ?,
                           voided_at = ?,
                           void_reason = ?
                       WHERE notification_id = ? AND student_id = ? AND status = 'Issued'`,
                    )
                    .run(
                      source,
                      nowIso,
                      truncateStr(sup.reason, 250),
                      al.notification_id,
                      al.student_id,
                    );
                  if (Number(vAck.changes) > 0) {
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
                      source,
                      truncateStr(sup.reason, 250),
                      nowIso,
                      al.notification_id,
                      al.student_id,
                    );
                  }
                }
              }

              const activeRevalAllocs = db
                .prepare(
                  `SELECT id, application_id, notification_id, student_id
                   FROM revaluation_payment_allocations
                   WHERE exam_fee_id = ? AND status = 'active'`,
                )
                .all(old.id) as unknown as Array<{
                id: string;
                application_id: string;
                notification_id: string;
                student_id: string;
              }>;

              if (activeRevalAllocs.length > 0) {
                db.prepare(
                  `UPDATE revaluation_payment_allocations
                   SET status = 'unlinked',
                       unlink_reason = ?,
                       unlinked_by = ?,
                       unlinked_at = ?,
                       updated_at = ?
                   WHERE exam_fee_id = ? AND status = 'active'`,
                ).run(truncateStr(sup.reason, 250), source, nowIso, nowIso, old.id);

                for (const ra of activeRevalAllocs) {
                  supersededOldStudentIds.add(String(ra.student_id));
                  impactedRevalAppIdsFromSupersede.add(String(ra.application_id));
                  db.prepare(
                    `UPDATE revaluation_acknowledgements
                     SET status = 'Voided',
                         voided_by = ?,
                         voided_at = ?,
                         void_reason = ?
                     WHERE application_id = ? AND status = 'Issued'`,
                  ).run(source, nowIso, truncateStr(sup.reason, 250), ra.application_id);
                }
              }

              db.prepare(
                `UPDATE fee_match_reviews
                 SET status = 'rejected',
                     matched_student_id = '',
                     resolved_by = ?,
                     resolved_at = ?,
                     resolution_note = ?,
                     updated_at = ?
                 WHERE exam_fee_id = ?`,
              ).run(source, nowIso, truncateStr(sup.reason, 250), nowIso, old.id);
            }

            writeAuditLog({
              actorId: null,
              actorUsername: source,
              actorRole: 'integration',
              action: 'EXAM_FEE_RECEIPT_AUTO_SUPERSEDED',
              target: `${supersededRowsMap.size} superseded receipt(s)`,
              details: `Auto-deleted ${supersededRowsMap.size} superseded bill row(s) replaced by reissued receipt_no entries.`,
              before: Array.from(supersededRowsMap.values()).map((s) => ({
                id: s.oldRow.id,
                receiptId: s.oldRow.receipt_id,
                receiptNo: s.oldRow.receipt_no,
                feeHead: s.oldRow.fee_head,
                amount: s.oldRow.amount,
                previousStudentId: s.oldRow.matched_student_id,
                supersededByReceiptId: s.supersededByReceiptId,
                supersededByStudentId: s.supersededByStudentId,
              })),
              ipAddress: extractClientIp(req),
            });
          }

          // 2. Upsert incoming receipt rows (and unlink stale wrong-student allocations if updated in-place)
          for (const row of toUpsert.values()) {
            upsertStmt.run(
              row.id,
              row.receiptId,
              row.receiptNo,
              row.receiptDate,
              row.academicYear,
              row.feeHead,
              row.feeType,
              row.feeTypeNote,
              row.entryKind,
              row.amount,
              row.paymentMode,
              row.paymentRef,
              row.counter,
              row.rollNo,
              row.studentName,
              row.fatherName,
              row.course,
              row.batch,
              row.feeStudentId,
              row.matchedStudentId,
              row.matched,
              source,
              row.capture,
              row.semesterHint,
              nowIso,
              nowIso,
              nowIso,
              nowIso,
            );

            if (row.matched && row.matchedStudentId) {
              const wrongStuAllocs = db
                .prepare(
                  `SELECT id, notification_id, student_id
                   FROM exam_fee_allocations
                   WHERE exam_fee_id = ? AND status = 'active' AND student_id != ?`,
                )
                .all(row.id, row.matchedStudentId) as unknown as Array<{
                id: string;
                notification_id: string;
                student_id: string;
              }>;
              if (wrongStuAllocs.length > 0) {
                const unlinkNote = `Receipt ${row.receiptNo} reassigned to updated student match`.slice(0, 250);
                db.prepare(
                  `UPDATE exam_fee_allocations
                   SET status = 'unlinked',
                       unlink_reason = ?,
                       unlinked_by = ?,
                       unlinked_at = ?,
                       updated_at = ?
                   WHERE exam_fee_id = ? AND status = 'active' AND student_id != ?`,
                ).run(unlinkNote, source, nowIso, nowIso, row.id, row.matchedStudentId);
                for (const al of wrongStuAllocs) {
                  supersededOldStudentIds.add(String(al.student_id));
                  impactedExamPairsFromSupersede.set(`${al.notification_id}|${al.student_id}`, {
                    notificationId: String(al.notification_id),
                    studentId: String(al.student_id),
                  });
                }
              }
            }

            if (row.resolution.reviewNeeded || row.resolution.enteredKind === 'aadhaar') {
              upsertFeeMatchReviewForReceipt({
                examFeeId: row.id,
                receiptId: row.receiptId,
                receiptNo: row.receiptNo,
                receiptDate: row.receiptDate,
                feeHead: row.feeHead,
                feeType: row.feeType,
                entryKind: row.entryKind,
                amount: row.amount,
                studentName: row.studentName,
                fatherName: row.fatherName,
                course: row.course,
                batch: row.batch,
                resolution: row.resolution,
              });
            }

            if (row.isWalkinTypoAuto && row.matchedStudentId && row.resolution.enteredDigits) {
              saveWalkinTypoVariantAlias({
                studentId: row.matchedStudentId,
                enteredDigits: row.resolution.enteredDigits,
                source: 'walkin_typo_auto',
              });
            }
          }

          // 3. Recalculate any previous student registrations/reval apps affected by superseded/reassigned allocations
          if (impactedExamPairsFromSupersede.size > 0) {
            const stuByNotif = new Map<string, Set<string>>();
            for (const pair of impactedExamPairsFromSupersede.values()) {
              const set = stuByNotif.get(pair.notificationId) || new Set<string>();
              set.add(pair.studentId);
              stuByNotif.set(pair.notificationId, set);
            }
            for (const [nid, sids] of stuByNotif.entries()) {
              const sidArr = Array.from(sids);
              recalculateNotificationRegistrationsFromAllocations(nid, sidArr, nowIso);
              recordNotificationPaymentDelta(nid, sidArr);
            }
          }
          for (const appId of impactedRevalAppIdsFromSupersede) {
            recalculateRevaluationApplicationFromAllocations(appId, nowIso);
          }

          writeAuditLog({
            actorId: null,
            actorUsername: source,
            actorRole: 'integration',
            action: 'EXAM_FEES_SYNCED',
            target: `${toUpsert.size} receipt item(s)`,
            details: `Synced ${toUpsert.size} exam fee item(s) [capture=${defaultCapture}] from ${source} (${unmatched} unmatched, ${autoLinkedAadhaar} auto-linked by Aadhaar, ${pendingReviewCount} pending review, ${conflictCount} conflict, ${feeTypeOverriddenCount} fee_type overridden from fee_head, ${supersededRowsMap.size} superseded old row(s) replaced, ${ignored} ignored, ${tombstoneIgnored} tombstoned, ${invalid} invalid).`,
            ipAddress: extractClientIp(req),
          });

          if (toUpsert.size > 0) {
            const examFeeIds: string[] = [];
            const examStudentIds: string[] = [];
            const revalFeeIds: string[] = [];
            const revalStudentIds: string[] = [];
            for (const row of toUpsert.values()) {
              if (row.feeType === 'Revaluation') {
                revalFeeIds.push(row.id);
                if (row.matchedStudentId) revalStudentIds.push(row.matchedStudentId);
              } else {
                examFeeIds.push(row.id);
                if (row.matchedStudentId) examStudentIds.push(row.matchedStudentId);
              }
            }
            if (examFeeIds.length > 0) {
              reconciledNotifications += reconcileOpenNotificationsForFeePush({
                feeIds: examFeeIds,
                matchedStudentIds: examStudentIds,
                actorUsername: source,
              });
            }
            if (revalFeeIds.length > 0) {
              reconciledNotifications += reconcileRevaluationPaymentsForPush({
                feeIds: revalFeeIds,
                matchedStudentIds: revalStudentIds,
                actorUsername: source,
              });
            }
          }
        });
      }

      const processingMs = Number((performance.now() - pushStartMs).toFixed(2));
      recordExamFeePushTiming({
        durationMs: processingMs,
        itemCount: body.items.length,
        at: nowIso,
      });
      console.warn(
        `[exam-fees] push received=${body.items.length} upserted=${toUpsert.size} superseded=${supersededRowsMap.size} ignored=${ignored} invalid=${invalid} fee_type_overridden=${feeTypeOverriddenCount} processing_ms=${processingMs}`,
      );

      if (toUpsert.size > 0 || supersededRowsMap.size > 0) {
        const eventStudentIds = Array.from(
          new Set([
            ...Array.from(toUpsert.values())
              .map((r) => r.matchedStudentId)
              .filter(Boolean),
            ...Array.from(supersededOldStudentIds),
          ]),
        );
        publishExamLiveEvent({
          type: 'fee_push',
          studentIds: eventStudentIds,
          feeIds: Array.from(toUpsert.keys()),
          count: toUpsert.size + supersededRowsMap.size,
          timestamp: nowIso,
        });
      }

      res.json({
        ok: true,
        received: body.items.length,
        upserted: toUpsert.size,
        autoReplaced: supersededRowsMap.size,
        ignored,
        tombstoneIgnored,
        invalid,
        unmatched,
        autoLinkedAadhaar,
        pendingReviewCount,
        conflictCount,
        feeTypeOverriddenCount,
        reconciledNotifications,
        capture: defaultCapture,
        processing_ms: processingMs,
        lastSynced: nowIso,
        results,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactAadhaarInString(
          err instanceof Error ? err.message : 'Failed to store exam fee records.',
        ),
      });
    }
  });

  app.get('/api/exam-fees', requireAuth, requirePermission('canView'), (req: Request, res: Response) => {
    try {
      const includeDeleted =
        req.query.include_deleted === '1' || req.query.include_deleted === 'true';
      const qType = truncateStr(req.query.fee_type, 24);
      const qHead = truncateStr(req.query.fee_head, 60);
      const includeReval =
        req.query.include_revaluation === '1' ||
        req.query.include_revaluation === 'true' ||
        qType.toLowerCase() === 'revaluation' ||
        qHead.toLowerCase() === 'revaluation fee';
      const feeScope: 'exam' | 'revaluation' | 'all' =
        qType.toLowerCase() === 'revaluation' || qHead.toLowerCase() === 'revaluation fee'
          ? 'revaluation'
          : includeReval
            ? 'all'
            : 'exam';

      const { items, deletedCount, lastSynced } = listExamFeeRecords({
        includeDeleted,
        feeScope,
      });
      const qRoll = cleanFeeRollNo(req.query.roll_no);
      const qCourseRaw = truncateStr(req.query.course, 80);
      const qCourseKey = qCourseRaw && qCourseRaw.toLowerCase() !== 'all' && qCourseRaw.toLowerCase() !== 'all courses'
        ? courseKeyOf(qCourseRaw)
        : '';
      const qBatchRaw = truncateStr(req.query.batch, 32);
      const qBatch = qBatchRaw && qBatchRaw.toLowerCase() !== 'all' && qBatchRaw.toLowerCase() !== 'all batches'
        ? normalizeBatchLabel(qBatchRaw)
        : '';
      const qAyRaw = truncateStr(req.query.academic_year, 24);
      const qAy = qAyRaw && qAyRaw.toLowerCase() !== 'all' ? normalizeAcademicYear(qAyRaw) : '';
      const qDateFrom = normalizeFeeDateIso(req.query.date_from);
      const qDateTo = normalizeFeeDateIso(req.query.date_to);
      const qSearch = truncateStr(req.query.search, 120).toLowerCase();

      const filtered = items.filter((item) => {
        if (qRoll && cleanFeeRollNo(item.rollNo) !== qRoll) return false;
        if (qCourseKey && courseKeyOf(item.course, item.rollNo) !== qCourseKey) return false;
        if (qBatch && normalizeBatchLabel(item.batch, item.course, item.rollNo) !== qBatch) return false;
        if (qAy && normalizeAcademicYear(item.academicYear, item.receiptDate) !== qAy) return false;
        if (qType && qType.toLowerCase() !== 'all' && item.feeType.toLowerCase() !== qType.toLowerCase()) return false;
        if (qHead && qHead.toLowerCase() !== 'all' && item.feeHead.toLowerCase() !== qHead.toLowerCase()) return false;
        if (qDateFrom && (!item.receiptDate || item.receiptDate < qDateFrom)) return false;
        if (qDateTo && (!item.receiptDate || item.receiptDate > qDateTo)) return false;
        if (qSearch) {
          const hay = `${item.rollNo} ${item.studentName} ${item.receiptNo} ${item.paymentRef}`.toLowerCase();
          if (!hay.includes(qSearch)) return false;
        }
        return true;
      });

      res.json({
        ok: true,
        items: filtered,
        total: filtered.length,
        deletedCount,
        lastSynced,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to load exam fee records.',
      });
    }
  });

  app.get('/api/exam-fees/summary', requireAuth, requirePermission('canView'), (_req: Request, res: Response) => {
    try {
      const { items, lastSynced } = listExamFeeRecords({
        includeDeleted: false,
        feeScope: 'exam',
      });
      let totalAmount = 0;
      let regularAmount = 0;
      let regularCount = 0;
      let supplementaryAmount = 0;
      let supplementaryCount = 0;
      let unmatchedCount = 0;
      const uniqueRolls = new Set<string>();

      const buildBuckets = (
        getKey: (item: ExamFeeRecord) => string,
      ): ExamFeesSummaryBucket[] => {
        const map = new Map<
          string,
          { amount: number; count: number; regularAmount: number; supplementaryAmount: number; rolls: Set<string> }
        >();
        for (const item of items) {
          const key = getKey(item) || 'Unspecified';
          const cur = map.get(key) || {
            amount: 0,
            count: 0,
            regularAmount: 0,
            supplementaryAmount: 0,
            rolls: new Set<string>(),
          };
          cur.amount += item.amount;
          cur.count++;
          if (item.feeType === 'Regular') cur.regularAmount += item.amount;
          else cur.supplementaryAmount += item.amount;
          if (item.rollNo) cur.rolls.add(cleanFeeRollNo(item.rollNo));
          map.set(key, cur);
        }
        return Array.from(map.entries())
          .map(([key, v]) => ({
            key,
            count: v.count,
            amount: Number(v.amount.toFixed(2)),
            regularAmount: Number(v.regularAmount.toFixed(2)),
            supplementaryAmount: Number(v.supplementaryAmount.toFixed(2)),
            studentsCount: v.rolls.size,
          }))
          .sort((a, b) => b.amount - a.amount || a.key.localeCompare(b.key));
      };

      for (const item of items) {
        totalAmount += item.amount;
        if (item.feeType === 'Regular') {
          regularAmount += item.amount;
          regularCount++;
        } else {
          supplementaryAmount += item.amount;
          supplementaryCount++;
        }
        if (!item.matched) unmatchedCount++;
        if (item.rollNo) uniqueRolls.add(cleanFeeRollNo(item.rollNo));
      }

      const summary: ExamFeesSummaryResponse = {
        totalAmount: Number(totalAmount.toFixed(2)),
        totalCount: items.length,
        regularAmount: Number(regularAmount.toFixed(2)),
        regularCount,
        supplementaryAmount: Number(supplementaryAmount.toFixed(2)),
        supplementaryCount,
        uniqueStudentsCount: uniqueRolls.size,
        unmatchedCount,
        lastSynced,
        byFeeType: buildBuckets((i) => i.feeType),
        byAcademicYear: buildBuckets((i) => i.academicYear),
        byCourse: buildBuckets((i) => i.course),
        byBatch: buildBuckets((i) => i.batch),
      };

      res.json({ ok: true, ...summary });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to summarize exam fees.',
      });
    }
  });

  app.post(
    '/api/exam-fees/delete-preview',
    requireAuth,
    requireDeleteOrEdit,
    (req: Request, res: Response) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const ids = Array.isArray(body.ids)
          ? body.ids.map((x) => truncateStr(x, 120)).filter(Boolean)
          : body.id
            ? [truncateStr(body.id, 120)]
            : [];
        const preview = previewDeleteExamFees(ids);
        res.json({ ok: true, preview });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to preview receipt deletion.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  app.post(
    '/api/exam-fees/bulk-soft-delete',
    requireAuth,
    requireDeleteOrEdit,
    (req: Request, res: Response) => {
      const actor = (req as FeeAuthRequest).authUser!;
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const ids = Array.isArray(body.ids)
          ? body.ids.map((x) => truncateStr(x, 120)).filter(Boolean)
          : [];
        const result = softDeleteExamFees({
          ids,
          reason: typeof body.reason === 'string' ? body.reason : '',
          confirmReceiptNo: typeof body.confirmReceiptNo === 'string' ? body.confirmReceiptNo : undefined,
          confirmText: typeof body.confirmText === 'string' ? body.confirmText : undefined,
          actor,
          ipAddress: extractClientIp(req),
        });
        res.json({ ok: true, ...result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to delete selected fee receipts.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  app.post(
    '/api/exam-fees/:id/soft-delete',
    requireAuth,
    requireDeleteOrEdit,
    (req: Request, res: Response) => {
      const actor = (req as FeeAuthRequest).authUser!;
      try {
        const id = truncateStr(req.params.id, 120);
        const body = (req.body || {}) as Record<string, unknown>;
        const result = softDeleteExamFees({
          ids: [id],
          reason: typeof body.reason === 'string' ? body.reason : '',
          confirmReceiptNo: typeof body.confirmReceiptNo === 'string' ? body.confirmReceiptNo : undefined,
          confirmText: typeof body.confirmText === 'string' ? body.confirmText : undefined,
          actor,
          ipAddress: extractClientIp(req),
        });
        res.json({ ok: true, ...result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to delete fee receipt.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  app.post(
    '/api/exam-fees/:id/restore',
    requireAuth,
    requireDeleteOrEdit,
    (req: Request, res: Response) => {
      const actor = (req as FeeAuthRequest).authUser!;
      try {
        const id = truncateStr(req.params.id, 120);
        const body = (req.body || {}) as Record<string, unknown>;
        const result = restoreExamFee({
          id,
          reason: typeof body.reason === 'string' ? body.reason : '',
          actor,
          ipAddress: extractClientIp(req),
        });
        res.json({ ok: true, ...result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to restore fee receipt.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({ ok: false, error: msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '') });
      }
    },
  );

  // --- Fee Match Review Queue & 1-Click Unlink ---

  app.get('/api/fee-matches/reviews', requireAuth, requirePermission('canView'), (req: Request, res: Response) => {
    try {
      const statusFilter = truncateStr(req.query.status, 32);
      const result = listFeeMatchReviews(statusFilter);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactAadhaarInString(err instanceof Error ? err.message : 'Failed to load fee match reviews.'),
      });
    }
  });

  app.post(
    '/api/fee-matches/reviews/:id/confirm',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as FeeAuthRequest).authUser!;
      try {
        const reviewId = truncateStr(req.params.id, 120);
        const body = (req.body || {}) as Record<string, unknown>;
        const studentId = truncateStr(body.studentId, 120);
        if (!studentId) {
          res.status(400).json({ ok: false, error: 'studentId is required to confirm match.' });
          return;
        }
        const out = confirmFeeMatchReview({
          reviewId,
          studentId,
          note: typeof body.note === 'string' ? body.note : undefined,
          saveAadhaarVariant: body.saveAadhaarVariant !== false,
          actor,
          ipAddress: extractClientIp(req),
        });
        publishExamLiveEvent({
          type: 'fee_review',
          studentIds: [studentId],
        });
        res.json({ ok: true, ...out });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to confirm fee match.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({
          ok: false,
          error: redactAadhaarInString(msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '')),
        });
      }
    },
  );

  app.post(
    '/api/fee-matches/reviews/:id/reject',
    requireAuth,
    requirePermission('canEdit'),
    (req: Request, res: Response) => {
      const actor = (req as FeeAuthRequest).authUser!;
      try {
        const reviewId = truncateStr(req.params.id, 120);
        const body = (req.body || {}) as Record<string, unknown>;
        const out = rejectFeeMatchReview({
          reviewId,
          reason: typeof body.reason === 'string' ? body.reason : 'Rejected by staff',
          actor,
          ipAddress: extractClientIp(req),
        });
        publishExamLiveEvent({ type: 'fee_review' });
        res.json({ ok: true, ...out });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to reject fee match.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({
          ok: false,
          error: redactAadhaarInString(msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '')),
        });
      }
    },
  );

  app.post(
    '/api/fee-matches/reviews/:id/create-student',
    requireAuth,
    requirePermission('canAdd'),
    (req: Request, res: Response) => {
      const actor = (req as FeeAuthRequest).authUser!;
      try {
        const reviewId = truncateStr(req.params.id, 120);
        const body = (req.body || {}) as Record<string, unknown>;
        const out = createStudentFromFeeReview({
          reviewId,
          admissionNo: truncateStr(body.admissionNo, 40),
          fullName: typeof body.fullName === 'string' ? body.fullName : undefined,
          fatherName: typeof body.fatherName === 'string' ? body.fatherName : undefined,
          dob: typeof body.dob === 'string' ? body.dob : undefined,
          gender: typeof body.gender === 'string' ? body.gender : undefined,
          course: typeof body.course === 'string' ? body.course : undefined,
          batch: typeof body.batch === 'string' ? body.batch : undefined,
          mobile: typeof body.mobile === 'string' ? body.mobile : undefined,
          aadhaarConsentNote: typeof body.aadhaarConsentNote === 'string' ? body.aadhaarConsentNote : undefined,
          actor,
          ipAddress: extractClientIp(req),
        });
        publishExamLiveEvent({
          type: 'fee_review',
          studentIds: out.student?.id ? [String(out.student.id)] : [],
        });
        res.status(201).json({ ok: true, ...out });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to create student from fee review.';
        const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
        res.status(status).json({
          ok: false,
          error: redactAadhaarInString(msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '')),
        });
      }
    },
  );

  const handleUnlink = (req: Request, res: Response): void => {
    const actor = (req as FeeAuthRequest).authUser!;
    try {
      const id = truncateStr(req.params.id, 120);
      const body = (req.body || {}) as Record<string, unknown>;
      const out = unlinkFeeMatch({
        idOrReviewId: id,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        actor,
        ipAddress: extractClientIp(req),
      });
      publishExamLiveEvent({ type: 'fee_review' });
      res.json({ ok: true, ...out });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to unlink fee match.';
      const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
      res.status(status).json({
        ok: false,
        error: redactAadhaarInString(msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '')),
      });
    }
  };

  app.post('/api/fee-matches/reviews/:id/unlink', requireAuth, requirePermission('canEdit'), handleUnlink);
  app.post('/api/exam-fees/:id/unlink', requireAuth, requirePermission('canEdit'), handleUnlink);

  app.get('/api/exam-fees/diagnostics', requireAuth, requirePermission('canView'), (_req: Request, res: Response) => {
    try {
      res.json({
        ok: true,
        ...getExamFeePushDiagnostics(),
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactAadhaarInString(
          err instanceof Error ? err.message : 'Failed to load push diagnostics.',
        ),
      });
    }
  });

  app.get('/api/exam-fees/corrections-report', requireAuth, requirePermission('canView'), (_req: Request, res: Response) => {
    try {
      const items = listFeeCounterCorrections();
      res.json({ ok: true, items, total: items.length });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactAadhaarInString(
          err instanceof Error ? err.message : 'Failed to build fee counter correction report.',
        ),
      });
    }
  });
}

