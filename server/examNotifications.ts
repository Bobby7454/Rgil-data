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
import type {
  BatchAdvanceCandidate,
  BatchSemesterHistoryEntry,
  BatchSemesterProgressRecord,
  CandidateAllocatedReceiptItem,
  CombinedExamCandidate,
  EligibilityApiResponse,
  ExamAcknowledgementRecord,
  ExamCandidateItem,
  ExamFeeCaptureMode,
  ExamFeeHead,
  ExamFeeScheduleRecord,
  ExamLateFeeTier,
  ExamNotificationCandidatesResponse,
  ExamNotificationPreviewResponse,
  ExamNotificationRecord,
  ExamNotificationStatus,
  ExamOtherFeeItem,
  ExamRegistrationStatus,
  LastChanceRule,
  NotificationDeletePreview,
  NotificationProgrammeKey,
  PaperCatalogRecord,
  PaperCatalogType,
  PaperResultRecord,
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
      progRaw === 'BBALLB' ? 'BBALLB' : progRaw === 'BALLB' ? 'BALLB' : progRaw === 'LLB' ? 'LLB' : null;
    if (!programme || !Number.isInteger(year) || year < 1990 || year > 2100) continue;
    const key = `${year}|${programme}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      year,
      programme,
      note: safeTruncate(r.note, 220) || `Last chance for ${year} admitted ${programme} batch`,
      snippet: safeTruncate(r.snippet, 240) || undefined,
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
    if (/^(LLB|BALLB|BBALLB):\d{1,2}$/.test(key)) {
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
  return {
    id: String(row.id),
    reference: String(row.reference_no || ''),
    title: String(row.title || ''),
    sessionLabel: String(row.session_label || row.exam_session || ''),
    semestersByProgramme: {
      LLB: sanitizeSemesterArray(semsRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(semsRaw.BALLB, 10),
      BBALLB: sanitizeSemesterArray(semsRaw.BBALLB, 10),
    },
    extraSupplementaryByProgramme: {
      LLB: sanitizeSemesterArray(extraRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(extraRaw.BALLB, 10),
      BBALLB: sanitizeSemesterArray(extraRaw.BBALLB, 10),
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
): BatchSemesterProgressRecord[] {
  const { students, results, readmissionHistory } = loadAllStudentsAndResults();
  const seeds = computeInitialBatchSemesterSeeds(students, results, readmissionHistory);
  const studentCountMap = new Map<string, number>();
  for (const s of seeds) {
    studentCountMap.set(`${s.courseKey}|${s.batch}`, s.studentCount);
  }

  const nowIso = new Date().toISOString();
  const upsertStmt = db.prepare(`
    INSERT INTO batch_semester_progress (
      id, programme, course_key, batch, current_semester,
      additional_semesters_json, highest_result_semester, confirmed,
      history_json, updated_by, updated_at
    ) VALUES (?, ?, ?, ?, ?, '[]', ?, 0, ?, ?, ?)
    ON CONFLICT(course_key, batch) DO UPDATE SET
      highest_result_semester = CASE
        WHEN excluded.highest_result_semester > batch_semester_progress.highest_result_semester
        THEN excluded.highest_result_semester
        ELSE batch_semester_progress.highest_result_semester
      END,
      current_semester = CASE
        WHEN batch_semester_progress.confirmed = 0 THEN excluded.current_semester
        ELSE batch_semester_progress.current_semester
      END
  `);

  runInTransaction(() => {
    for (const s of seeds) {
      const id = `bsp_${s.courseKey.toLowerCase()}_${s.batch.replace(/[^a-zA-Z0-9]+/g, '_')}`;
      const history: BatchSemesterHistoryEntry[] = [
        {
          previousSemester: 0,
          nextSemester: s.seededSemester,
          action: 'seed',
          reason:
            s.highestResultSemester > 0
              ? `Auto-detected from regular-attempt results (Sem ${s.highestResultSemester})`
              : 'Auto-detected as Sem 1 (no stored results yet)',
          updatedBy: actorUsername,
          updatedAt: nowIso,
        },
      ];
      upsertStmt.run(
        id,
        s.programme,
        s.courseKey,
        s.batch,
        s.seededSemester,
        s.highestResultSemester,
        JSON.stringify(history),
        actorUsername,
        nowIso,
      );
    }
  });

  const rows = db
    .prepare(
      `SELECT * FROM batch_semester_progress
       ORDER BY batch DESC, course_key ASC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  return rows.map((r) => serializeBatchProgressRow(r, studentCountMap));
}

export function recomputeBatchSemesterProgress(actorUsername = 'system'): BatchSemesterProgressRecord[] {
  const { students, results, readmissionHistory } = loadAllStudentsAndResults();
  const seeds = computeInitialBatchSemesterSeeds(students, results, readmissionHistory);
  const nowIso = new Date().toISOString();

  runInTransaction(() => {
    const getStmt = db.prepare('SELECT * FROM batch_semester_progress WHERE course_key = ? AND batch = ?');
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

    for (const s of seeds) {
      const existing = getStmt.get(s.courseKey, s.batch) as unknown as Record<string, unknown> | undefined;
      if (!existing) {
        const id = `bsp_${s.courseKey.toLowerCase()}_${s.batch.replace(/[^a-zA-Z0-9]+/g, '_')}`;
        const history: BatchSemesterHistoryEntry[] = [
          {
            previousSemester: 0,
            nextSemester: s.seededSemester,
            action: 'seed',
            reason:
              s.highestResultSemester > 0
                ? `Auto-detected from regular-attempt results (Sem ${s.highestResultSemester})`
                : 'Auto-detected as Sem 1 (no stored results yet)',
            updatedBy: actorUsername,
            updatedAt: nowIso,
          },
        ];
        insStmt.run(
          id,
          s.programme,
          s.courseKey,
          s.batch,
          s.seededSemester,
          s.highestResultSemester,
          JSON.stringify(history),
          actorUsername,
          nowIso,
        );
      } else {
        const prevSem = Number(existing.current_semester) || 0;
        const prevHigh = Number(existing.highest_result_semester) || 0;
        const nextHigh = Math.max(prevHigh, s.highestResultSemester);
        const shouldAdvanceSem =
          s.highestResultSemester > prevHigh || Number(existing.confirmed) === 0;
        const nextSem = shouldAdvanceSem ? s.seededSemester : prevSem;
        if (nextSem !== prevSem || nextHigh !== prevHigh) {
          const history = safeJsonParse<BatchSemesterHistoryEntry[]>(existing.history_json, []);
          if (nextSem !== prevSem) {
            history.unshift({
              previousSemester: prevSem,
              nextSemester: nextSem,
              action: 'seed',
              reason: `Re-detected after new results/readmission update (highest regular Sem ${s.highestResultSemester})`,
              updatedBy: actorUsername,
              updatedAt: nowIso,
            });
          }
          updStmt.run(
            nextSem,
            nextHigh,
            JSON.stringify(history.slice(0, 40)),
            actorUsername,
            nowIso,
            String(existing.id),
          );
        }
      }
    }
  });

  return ensureBatchSemesterProgressSeeded(actorUsername);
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
      `SELECT
        COUNT(*) AS regCount,
        SUM(CASE WHEN voided_at = '' AND (status = 'Acknowledged' OR acknowledgement_no != '') THEN 1 ELSE 0 END) AS ackCount
       FROM exam_registrations
       WHERE notification_id = ?`,
    )
    .get(notificationId) as unknown as { regCount: number; ackCount: number | null };

  const combAckStats = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM exam_acknowledgements
       WHERE notification_id = ? AND status = 'Issued'`,
    )
    .get(notificationId) as unknown as { cnt: number };

  const payStats = db
    .prepare(
      `SELECT COUNT(*) AS payCount
       FROM exam_registration_payments erp
       INNER JOIN exam_registrations er ON er.id = erp.registration_id
       WHERE er.notification_id = ?`,
    )
    .get(notificationId) as unknown as { payCount: number };

  const allocStats = db
    .prepare(
      `SELECT COUNT(*) AS allocCount
       FROM exam_fee_allocations
       WHERE notification_id = ? AND status = 'active'`,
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
  const matchedPaymentsCount = Math.max(
    Number(allocStats?.allocCount) || 0,
    Number(payStats?.payCount) || 0,
  );
  const issuedAcknowledgementsCount = Math.max(
    Number(combAckStats?.cnt) || 0,
    Number(regStats?.ackCount) || 0,
  );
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

    const delPayRes = db
      .prepare(
        `DELETE FROM exam_registration_payments
         WHERE registration_id IN (SELECT id FROM exam_registrations WHERE notification_id = ?)`,
      )
      .run(id);
    unlinkedPayments = Math.max(
      Number(unlinkAllocRes.changes) || 0,
      Number(delPayRes.changes) || 0,
    );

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

function serializeAcknowledgementRow(row: Record<string, unknown>): ExamAcknowledgementRecord {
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
  };
}

function loadAcknowledgementsForNotification(notificationId: string): {
  all: ExamAcknowledgementRecord[];
  activeByStudent: Map<string, ExamAcknowledgementRecord>;
} {
  const rows = db
    .prepare('SELECT * FROM exam_acknowledgements WHERE notification_id = ? ORDER BY issued_at DESC')
    .all(notificationId) as unknown as Array<Record<string, unknown>>;
  const all = rows.map(serializeAcknowledgementRow);
  const activeByStudent = new Map<string, ExamAcknowledgementRecord>();
  for (const ack of all) {
    if (ack.status === 'Issued' && !activeByStudent.has(ack.studentId)) {
      activeByStudent.set(ack.studentId, ack);
    }
  }
  return { all, activeByStudent };
}

function cleanRollMatch(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase();
}

function loadCandidateInputs(notificationId: string): {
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
  const { students, results, readmissionHistory } = loadAllStudentsAndResults();
  const catalog = getAllPaperCatalog();
  const batchProgress = ensureBatchSemesterProgressSeeded('system');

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
): void {
  const catalog = getAllPaperCatalog();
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

  const { students, results, readmissionHistory } = loadAllStudentsAndResults();
  const stuById = new Map<string, StudentRecord>();
  const stuByReg = new Map<string, StudentRecord>();
  for (const s of students) {
    stuById.set(s.id, s);
    const cr = cleanRollMatch(s.regNo);
    if (cr) stuByReg.set(cr, s);
  }

  const nowIso = new Date().toISOString();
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

  // Precompute notification candidate list outside runInTransaction (since loadCandidateInputs calls ensureBatchSemesterProgressSeeded which opens its own transaction)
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
      const batchProgress = ensureBatchSemesterProgressSeeded(actorUsername);
      const inputs = loadCandidateInputs(notification.id);
      const lists = buildCandidateListsForNotification({
        notification,
        students,
        results,
        catalog,
        batchProgress,
        optionalChoices: inputs.optionalChoices,
        semesterOverrides: inputs.semesterOverrides,
        arrearAdjustments: inputs.arrearAdjustments,
        supplementarySelections: inputs.supplementarySelections,
        earlierRegistrationPapersByStudent: inputs.earlierRegistrationPapersByStudent,
      });
      notifRegularCands = lists.regular;
    }
  }

  runInTransaction(() => {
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

      upsertChoice.run(
        `opt_${crypto.randomUUID()}`,
        stu.id,
        stu.regNo,
        matchedOpt.programme,
        r.semester,
        matchedOpt.optionalGroup,
        matchedOpt.paperCode,
        actorUsername,
        `Detected from stored Semester ${r.semester} result`,
        'result_history',
        '',
        nowIso,
      );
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
        upsertChoice.run(
          `opt_${crypto.randomUUID()}`,
          regCand.studentId,
          regCand.regNo,
          catOpt.programme,
          sem,
          catOpt.optionalGroup,
          catOpt.paperCode,
          actorUsername,
          `Set for session via notification "${notification.title}"`,
          'notification_session',
          notification.id,
          nowIso,
        );
      }
    }
  });
  void readmissionHistory;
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
      `SELECT COALESCE(SUM(allocated_amount), 0) AS total_paid
       FROM exam_fee_allocations
       WHERE registration_id = ? AND status = 'active'`,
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

export function refreshExamFeeClassifications(): void {
  const openNotifications = getAllExamNotifications('active').filter((n) => n.status === 'open');
  const openWindows = openNotifications
    .map((n) => computeNotificationPaymentWindow(n))
    .filter((w) => w.isConfigured);

  const activeAllocRows = db
    .prepare(
      `SELECT efa.exam_fee_id, COALESCE(SUM(efa.allocated_amount), 0) AS total_allocated
       FROM exam_fee_allocations efa
       INNER JOIN exam_notifications en ON en.id = efa.notification_id
       WHERE efa.status = 'active' AND en.deleted_at IS NULL
       GROUP BY efa.exam_fee_id`,
    )
    .all() as unknown as Array<{ exam_fee_id: string; total_allocated: number }>;
  const allocMap = new Map<string, number>();
  for (const r of activeAllocRows) {
    allocMap.set(String(r.exam_fee_id), Number(r.total_allocated) || 0);
  }

  const feeRows = db
    .prepare(
      `SELECT id, receipt_date, capture, received_at, synced_at, created_at, amount,
              timing_classification, classification, classification_reason
       FROM exam_fees`,
    )
    .all() as unknown as Array<{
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

  const upd = db.prepare(
    `UPDATE exam_fees
     SET timing_classification = ?, classification = ?, classification_reason = ?
     WHERE id = ?`,
  );

  runInTransaction(() => {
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
        upd.run(computed.timingClassification, computed.classification, computed.reason, row.id);
      }
    }
  });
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
       WHERE efa.exam_fee_id = ? AND efa.status = 'active' AND en.deleted_at IS NULL`,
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

    db.prepare(
      `INSERT INTO exam_registration_payments (
        id, registration_id, exam_fee_id, allocated_amount, match_mode, matched_by, notes, created_at
      ) VALUES (?, ?, ?, ?, 'manual', ?, ?, ?)
      ON CONFLICT(registration_id, exam_fee_id) DO UPDATE SET
        allocated_amount = excluded.allocated_amount,
        match_mode = 'manual',
        matched_by = excluded.matched_by,
        notes = excluded.notes`,
    ).run(
      `erp_${crypto.randomUUID()}`,
      params.registrationId,
      params.examFeeId,
      newTotalForPair,
      params.actor.username,
      cleanReason,
      nowIso,
    );

    db.prepare('UPDATE exam_fees SET historical_override = 1, updated_at = ? WHERE id = ?').run(
      nowIso,
      params.examFeeId,
    );

    const nextReg = recalculateRegistrationRowStatus(params.registrationId, nowIso);
    if (nextReg) regResult = nextReg;
  });

  refreshExamFeeClassifications();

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

    db.prepare(
      'DELETE FROM exam_registration_payments WHERE registration_id = ? AND exam_fee_id = ?',
    ).run(String(before.registration_id), String(before.exam_fee_id));

    const nextReg = recalculateRegistrationRowStatus(String(before.registration_id), nowIso);
    if (nextReg) regResult = nextReg;
  });

  refreshExamFeeClassifications();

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

export function syncRegistrationsAndMatchPayments(
  notificationId: string,
  actorUsername = 'system',
): void {
  const notification = getExamNotificationById(notificationId);
  if (!notification) return;

  // Rule 7: Closing a notification freezes its registrations and payment allocations.
  if (notification.status === 'closed') {
    return;
  }

  syncStudentOptionalChoicesFromNotificationAndResults(notification, actorUsername);
  const inputs = loadCandidateInputs(notification.id);
  const computed = buildCandidateListsForNotification({
    notification,
    ...inputs,
  });

  const nowIso = new Date().toISOString();
  const paymentWindow = computeNotificationPaymentWindow(notification);

  runInTransaction(() => {
    const existingRegRows = db
      .prepare('SELECT * FROM exam_registrations WHERE notification_id = ?')
      .all(notification.id) as unknown as Array<Record<string, unknown>>;
    const existingByKey = new Map<string, Record<string, unknown>>();
    for (const r of existingRegRows) {
      existingByKey.set(`${String(r.student_id)}|${String(r.kind)}|${Number(r.semester) || 0}`, r);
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

    const activeRegIds: string[] = [];
    const regMetaById = new Map<
      string,
      { studentId: string; kind: 'Regular' | 'Supplementary'; semester: number; feeDue: number; currentStatus: string }
    >();

    for (const rc of computed.regular) {
      const sem = rc.regularSemester || rc.effectiveSemester || 0;
      const key = `${rc.studentId}|Regular|${sem}`;
      const existing = existingByKey.get(key);
      const regId = existing ? String(existing.id) : `reg_${crypto.randomUUID()}`;
      const feeDue = Number(rc.feeDue ?? 1000);
      upsertReg.run(
        regId,
        notification.id,
        rc.studentId,
        rc.regNo,
        'Regular',
        sem,
        JSON.stringify(rc.papers),
        feeDue,
        nowIso,
        nowIso,
      );
      activeRegIds.push(regId);
      regMetaById.set(regId, {
        studentId: rc.studentId,
        kind: 'Regular',
        semester: sem,
        feeDue,
        currentStatus: existing ? String(existing.status || 'Eligible') : 'Eligible',
      });
    }

    for (const ac of computed.arrears) {
      // Remove stale un-split semester=0 supplementary registration only if it has no active allocations
      const staleZero = existingByKey.get(`${ac.studentId}|Supplementary|0`);
      if (staleZero) {
        const staleAllocCnt = db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE registration_id = ? AND status = 'active'",
          )
          .get(String(staleZero.id)) as unknown as { cnt: number };
        if (Number(staleAllocCnt?.cnt || 0) === 0) {
          db.prepare('DELETE FROM exam_registration_payments WHERE registration_id = ?').run(
            String(staleZero.id),
          );
          db.prepare('DELETE FROM exam_registrations WHERE id = ?').run(String(staleZero.id));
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
        upsertReg.run(
          regId,
          notification.id,
          ac.studentId,
          ac.regNo,
          'Supplementary',
          sem,
          JSON.stringify(semPapers),
          semFeeDue,
          nowIso,
          nowIso,
        );
        activeRegIds.push(regId);
        regMetaById.set(regId, {
          studentId: ac.studentId,
          kind: 'Supplementary',
          semester: sem,
          feeDue: semFeeDue,
          currentStatus: existing ? String(existing.status || 'Eligible') : 'Eligible',
        });
      }
    }

    // Rule 2 & 3: NEVER delete or wipe existing allocations!
    // Perform persistent incremental matching ONLY when the notification is 'open' AND has a configured Payment Window.
    if (notification.status === 'open' && paymentWindow.isConfigured) {
      const allUsedRows = db
        .prepare(
          `SELECT efa.exam_fee_id, COALESCE(SUM(efa.allocated_amount), 0) AS used_amount
           FROM exam_fee_allocations efa
           INNER JOIN exam_notifications en ON en.id = efa.notification_id
           WHERE efa.status = 'active' AND en.deleted_at IS NULL
           GROUP BY efa.exam_fee_id`,
        )
        .all() as unknown as Array<{ exam_fee_id: string; used_amount: number }>;
      const usedByFeeId = new Map<string, number>();
      for (const r of allUsedRows) {
        usedByFeeId.set(String(r.exam_fee_id), Number(r.used_amount) || 0);
      }

      const paidByRegRows = db
        .prepare(
          `SELECT registration_id, COALESCE(SUM(allocated_amount), 0) AS paid
           FROM exam_fee_allocations
           WHERE notification_id = ? AND status = 'active'
           GROUP BY registration_id`,
        )
        .all(notification.id) as unknown as Array<{ registration_id: string; paid: number }>;
      const existingPaidByRegId = new Map<string, number>();
      for (const m of paidByRegRows) {
        existingPaidByRegId.set(String(m.registration_id), Number(m.paid) || 0);
      }

      const existingPairRows = db
        .prepare(
          `SELECT id, exam_fee_id, registration_id, allocated_amount, match_mode
           FROM exam_fee_allocations
           WHERE notification_id = ? AND status = 'active'`,
        )
        .all(notification.id) as unknown as Array<{
          id: string;
          exam_fee_id: string;
          registration_id: string;
          allocated_amount: number;
          match_mode: string;
        }>;
      const pairAmountMap = new Map<string, number>();
      for (const p of existingPairRows) {
        pairAmountMap.set(
          `${p.exam_fee_id}|${p.registration_id}`,
          Number(p.allocated_amount) || 0,
        );
      }

      const unlinkedPairRows = db
        .prepare(
          `SELECT exam_fee_id, registration_id
           FROM exam_fee_allocations
           WHERE notification_id = ? AND status = 'unlinked'`,
        )
        .all(notification.id) as unknown as Array<{
          exam_fee_id: string;
          registration_id: string;
        }>;
      const unlinkedPairKeys = new Set<string>(
        unlinkedPairRows.map((u) => `${u.exam_fee_id}|${u.registration_id}`),
      );

      const stuIdByRoll = new Map<string, string>();
      for (const st of inputs.students) {
        if (st.deleted || st.status === 'Discontinued' || st.transferStatus === 'Transferred Out') {
          continue;
        }
        const cr = cleanRollMatch(st.regNo);
        if (cr) stuIdByRoll.set(cr, st.id);
      }

      const regsByStuAndKind = new Map<
        string,
        Array<{
          regId: string;
          studentId: string;
          kind: 'Regular' | 'Supplementary';
          semester: number;
          feeDue: number;
          paidSoFar: number;
        }>
      >();
      for (const [regId, meta] of regMetaById.entries()) {
        if (meta.currentStatus === 'Withdrawn' || meta.currentStatus === 'Exempt') continue;
        const listKey = `${meta.studentId}|${meta.kind}`;
        const list = regsByStuAndKind.get(listKey) || [];
        list.push({
          regId,
          studentId: meta.studentId,
          kind: meta.kind,
          semester: meta.semester,
          feeDue: meta.feeDue,
          paidSoFar: existingPaidByRegId.get(regId) || 0,
        });
        regsByStuAndKind.set(listKey, list);
      }
      for (const list of regsByStuAndKind.values()) {
        list.sort((a, b) => a.semester - b.semester);
      }

      const feeRows = db
        .prepare(
          `SELECT id, fee_head, fee_type, amount, roll_no, matched_student_id, receipt_date, classification, created_at
           FROM exam_fees
           WHERE classification != 'Ignored'
           ORDER BY receipt_date ASC, created_at ASC, id ASC`,
        )
        .all() as unknown as Array<{
          id: string;
          fee_head: string;
          fee_type: string;
          amount: number;
          roll_no: string;
          matched_student_id: string;
          receipt_date: string;
          classification: string;
          created_at: string;
        }>;

      const upsertAlloc = db.prepare(`
        INSERT INTO exam_fee_allocations (
          id, exam_fee_id, registration_id, notification_id, student_id, kind, semester,
          allocated_amount, match_mode, allocated_by, notes, status,
          unlink_reason, unlinked_by, unlinked_at, cleanup_batch_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?, ?, 'active', '', '', '', '', ?, ?)
        ON CONFLICT(exam_fee_id, registration_id) WHERE status = 'active' DO UPDATE SET
          allocated_amount = ROUND(exam_fee_allocations.allocated_amount + excluded.allocated_amount, 2),
          updated_at = excluded.updated_at
      `);

      const mirrorLegacyPay = db.prepare(`
        INSERT INTO exam_registration_payments (
          id, registration_id, exam_fee_id, allocated_amount, match_mode, matched_by, notes, created_at
        ) VALUES (?, ?, ?, ?, 'auto', ?, ?, ?)
        ON CONFLICT(registration_id, exam_fee_id) DO UPDATE SET
          allocated_amount = excluded.allocated_amount
      `);

      for (const fee of feeRows) {
        // Rule 1 & 8: Only receipts strictly within this notification's payment window auto-match
        if (!isDateInPaymentWindow(fee.receipt_date, paymentWindow)) {
          continue;
        }

        const stuId =
          (fee.matched_student_id
            ? inputs.students.find(
                (s) =>
                  s.id === fee.matched_student_id &&
                  !s.deleted &&
                  s.status !== 'Discontinued' &&
                  s.transferStatus !== 'Transferred Out',
              )?.id
            : undefined) || stuIdByRoll.get(cleanRollMatch(fee.roll_no));
        if (!stuId) continue;

        const totalAmount = Number(fee.amount) || 0;
        const alreadyUsed = usedByFeeId.get(fee.id) || 0;
        let avail = Number((totalAmount - alreadyUsed).toFixed(2));
        if (avail <= 0.009) continue;

        // Strict separation: Exam Fee / UG Exam Fee -> Regular ONLY; UG Supply Fee -> Supplementary ONLY
        const isSuppReceipt =
          String(fee.fee_type).toLowerCase() === 'supplementary' ||
          String(fee.fee_head).toLowerCase() === 'ug supply fee';
        const targetKind: 'Regular' | 'Supplementary' = isSuppReceipt ? 'Supplementary' : 'Regular';
        const targets = regsByStuAndKind.get(`${stuId}|${targetKind}`) || [];
        if (targets.length === 0) continue;

        const perRegDelta = new Map<string, { amt: number; semester: number; studentId: string }>();

        // Allocate strictly in ascending semester order ONLY up to each component's remaining due.
        // Rule 4: Any overpayment remains unallocated on the receipt (never dumped onto a component).
        for (const t of targets) {
          if (avail <= 0.009) break;
          if (unlinkedPairKeys.has(`${fee.id}|${t.regId}`)) continue;
          const need = Math.max(0, Number((t.feeDue - t.paidSoFar).toFixed(2)));
          if (need <= 0) continue;
          const alloc = Math.min(avail, need);
          t.paidSoFar = Number((t.paidSoFar + alloc).toFixed(2));
          avail = Number((avail - alloc).toFixed(2));
          const prev = perRegDelta.get(t.regId);
          perRegDelta.set(t.regId, {
            amt: Number(((prev?.amt || 0) + alloc).toFixed(2)),
            semester: t.semester,
            studentId: t.studentId,
          });
        }

        let allocatedDeltaTotal = 0;
        for (const [regId, info] of perRegDelta.entries()) {
          if (info.amt <= 0) continue;
          allocatedDeltaTotal += info.amt;
          upsertAlloc.run(
            `alloc_${crypto.randomUUID()}`,
            fee.id,
            regId,
            notification.id,
            info.studentId,
            targetKind,
            info.semester,
            info.amt,
            actorUsername,
            `Auto-matched ${targetKind} Sem ${info.semester}`,
            nowIso,
            nowIso,
          );
          const pairKey = `${fee.id}|${regId}`;
          const nextPairTotal = Number(((pairAmountMap.get(pairKey) || 0) + info.amt).toFixed(2));
          pairAmountMap.set(pairKey, nextPairTotal);
          mirrorLegacyPay.run(
            `erp_${crypto.randomUUID()}`,
            regId,
            fee.id,
            nextPairTotal,
            actorUsername,
            `Auto-matched ${targetKind} Sem ${info.semester}`,
            nowIso,
          );
        }
        if (allocatedDeltaTotal > 0) {
          usedByFeeId.set(fee.id, Number((alreadyUsed + allocatedDeltaTotal).toFixed(2)));
        }
      }
    }

    // Recompute fee_paid and status strictly from active exam_fee_allocations
    const { activeByStudent } = loadAcknowledgementsForNotification(notification.id);
    const totalPayRows = db
      .prepare(
        `SELECT er.id AS reg_id, er.student_id, er.kind, er.fee_due, er.status,
                COALESCE(SUM(CASE WHEN efa.status = 'active' THEN efa.allocated_amount ELSE 0 END), 0) AS total_paid
         FROM exam_registrations er
         LEFT JOIN exam_fee_allocations efa ON efa.registration_id = er.id
         WHERE er.notification_id = ?
         GROUP BY er.id`,
      )
      .all(notification.id) as unknown as Array<{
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
      const paid = Number((Number(r.total_paid) || 0).toFixed(2));
      const due = Number(r.fee_due) || 0;
      if (r.status === 'Exempt' || r.status === 'Withdrawn') {
        updStatus.run(paid, r.status, nowIso, r.reg_id);
        continue;
      }
      const ack = activeByStudent.get(r.student_id);
      const isCoveredByAck =
        Boolean(ack) && (!ack!.isPartial || (due > 0 && paid >= due));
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
      updStatus.run(paid, nextStatus, nowIso, r.reg_id);
    }
  });

  refreshExamFeeClassifications();
}

export function reconcileAllOpenNotificationsForExamFees(actorUsername = 'fee-counter'): number {
  const rows = db
    .prepare("SELECT id FROM exam_notifications WHERE status = 'open' AND deleted_at IS NULL ORDER BY created_at DESC")
    .all() as unknown as Array<{ id: string }>;
  for (const r of rows) {
    syncRegistrationsAndMatchPayments(String(r.id), actorUsername);
  }
  refreshExamFeeClassifications();
  return rows.length;
}

export function buildNotificationCandidatesPayload(
  notification: ExamNotificationRecord,
  opts?: { skipAutoSync?: boolean },
): ExamNotificationCandidatesResponse {
  if (!opts?.skipAutoSync && notification.status !== 'closed') {
    syncRegistrationsAndMatchPayments(notification.id, 'system');
  }
  const freshNotif = getExamNotificationById(notification.id) || notification;
  const inputs = loadCandidateInputs(freshNotif.id);

  const computed = buildCandidateListsForNotification({
    notification: freshNotif,
    ...inputs,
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
       WHERE efa.notification_id = ? AND efa.status = 'active'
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
  for (const p of payRows) {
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
      allocatedAmount: Number(p.allocated_amount) || 0,
      matchMode: p.match_mode === 'manual' ? 'manual' : 'auto',
    });
    allocReceiptsByReg.set(p.registration_id, rList);
  }

  const { all: acknowledgements, activeByStudent } = loadAcknowledgementsForNotification(freshNotif.id);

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
    const semKey = Number(reg.semester) || 0;
    suppRegHydrationByStudentSem.set(`${String(reg.student_id)}|${semKey}`, {
      registrationId: regId,
      feePaid: Number(reg.fee_paid) || 0,
      status: String(reg.status || 'Eligible') as ExamRegistrationStatus,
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
      return {
        ...item,
        registrationId: regId,
        registrationStatus: String(reg.status || 'Eligible') as ExamRegistrationStatus,
        feePaid: Number(reg.fee_paid) || 0,
        acknowledgementNo: activeAck?.acknowledgementNo || String(reg.acknowledgement_no || ''),
        transactionIds: txByReg.get(regId) || [],
        receiptNos: recByReg.get(regId) || [],
      };
    }

    // Supplementary: sum across all per-semester registration rows for this student
    const stuSuppRegs = regRows.filter(
      (r) => String(r.student_id) === item.studentId && String(r.kind) === 'Supplementary',
    );
    if (stuSuppRegs.length === 0) return item;
    const firstReg = stuSuppRegs[0];
    const totalPaid = Number(
      stuSuppRegs.reduce((s, r) => s + (Number(r.fee_paid) || 0), 0).toFixed(2),
    );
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
      registrationStatus: String(firstReg.status || 'Eligible') as ExamRegistrationStatus,
      feePaid: totalPaid,
      acknowledgementNo: activeAck?.acknowledgementNo || String(firstReg.acknowledgement_no || ''),
      transactionIds: Array.from(txSet),
      receiptNos: Array.from(recSet),
    };
  };

  const assembled = assembleCombinedCandidates({
    notification: freshNotif,
    regular: computed.regular.map(hydrate),
    arrears: computed.arrears.map(hydrate),
    regAllocatedReceiptsByStudentSem,
    suppRegHydrationByStudentSem,
    acknowledgementsByStudent: activeByStudent,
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

  return {
    notification: freshNotif,
    regular: assembled.regular,
    arrears: assembled.arrears,
    combined: assembled.combined,
    acknowledgements,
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
    },
  };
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
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
  skipSync?: boolean;
}): ExamAcknowledgementRecord {
  const {
    notificationId,
    studentId,
    partial = false,
    reason = '',
    actor,
    ipAddress = null,
    skipSync = false,
  } = params;

  const notif = getExamNotificationById(notificationId);
  if (!notif) {
    throw new Error('NOT_FOUND: Exam notification not found.');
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
        total_fee_due, total_fee_paid, status, issued_by, issued_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Issued', ?, ?)`,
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
    );

    const regRows = db
      .prepare('SELECT id, kind, fee_due, fee_paid, status FROM exam_registrations WHERE notification_id = ? AND student_id = ?')
      .all(notificationId, studentId) as unknown as Array<{
        id: string;
        kind: string;
        fee_due: number;
        fee_paid: number;
        status: string;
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
           status = ?,
           updated_at = ?
       WHERE id = ?`,
    );
    for (const r of regRows) {
      if (r.status === 'Withdrawn') continue;
      const compPaid =
        r.status === 'Paid' ||
        r.status === 'Exempt' ||
        r.status === 'Acknowledged' ||
        ((Number(r.fee_due) || 0) > 0 && (Number(r.fee_paid) || 0) >= (Number(r.fee_due) || 0)) ||
        ((Number(r.fee_due) || 0) === 0 && (Number(r.fee_paid) || 0) > 0);
      const nextRegStatus =
        !isPartial || compPaid
          ? 'Acknowledged'
          : (Number(r.fee_paid) || 0) > 0
            ? 'Partially Paid'
            : 'Eligible';
      updReg.run(ackNo, verificationToken, nowIso, actor.username, nextRegStatus, nowIso, r.id);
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
           status = CASE WHEN status = 'Acknowledged' THEN 'Paid' ELSE status END,
           updated_at = ?
       WHERE notification_id = ? AND student_id = ?`,
    ).run(nowIso, actor.username, cleanReason, nowIso, notificationId, before.studentId);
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
    syncRegistrationsAndMatchPayments(notificationId, actor.username);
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

export function registerExamNotificationRoutes({
  app,
  requireAuth,
  requirePermission,
  extractClientIp,
  verifyExamFeeApiKey,
}: RegisterExamNotificationRoutesOptions): void {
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

    const semestersByProgramme = {
      LLB: sanitizeSemesterArray(semsRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(semsRaw.BALLB, 10),
      BBALLB: sanitizeSemesterArray(semsRaw.BBALLB, 10),
    };
    const extraSupplementaryByProgramme = {
      LLB: sanitizeSemesterArray(extraRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(extraRaw.BALLB, 10),
      BBALLB: sanitizeSemesterArray(extraRaw.BBALLB, 10),
    };
    const lastChanceRules = sanitizeLastChanceRules(body.lastChanceRules);

    recomputeBatchSemesterProgress(actor.username);
    const inputs = loadCandidateInputs('');
    const preview: ExamNotificationPreviewResponse = buildNotificationPreview({
      semestersByProgramme,
      extraSupplementaryByProgramme,
      lastChanceRules,
      students: inputs.students,
      results: inputs.results,
      readmissionHistory: inputs.readmissionHistory,
      catalog: inputs.catalog,
      batchProgress: inputs.batchProgress,
      optionalChoices: inputs.optionalChoices,
      semesterOverrides: inputs.semesterOverrides,
      arrearAdjustments: inputs.arrearAdjustments,
    });

    res.json({ ok: true, preview });
  });

  app.post('/api/exam-notifications', largeNotifJson, requireAuth, requireAddOrEdit, (req: Request, res: Response) => {
    const actor = (req as NotificationAuthRequest).authUser!;
    const body = (req.body || {}) as Record<string, unknown>;

    const reference = safeTruncate(body.reference, 80);
    const title = safeTruncate(body.title, 200);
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
      BBALLB: sanitizeSemesterArray(semsRaw.BBALLB, 10),
    };
    const extraSuppByProg = {
      LLB: sanitizeSemesterArray(extraRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(extraRaw.BALLB, 10),
      BBALLB: sanitizeSemesterArray(extraRaw.BBALLB, 10),
    };

    if (
      semsByProg.LLB.length === 0 &&
      semsByProg.BALLB.length === 0 &&
      semsByProg.BBALLB.length === 0 &&
      extraSuppByProg.LLB.length === 0 &&
      extraSuppByProg.BALLB.length === 0 &&
      extraSuppByProg.BBALLB.length === 0
    ) {
      res.status(400).json({
        ok: false,
        error: 'Select at least one semester for LL.B., B.A. LL.B., or BBA.LL.B.',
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
    const title = safeTruncate(body.title ?? existingRow.title, 200);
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
      BBALLB: sanitizeSemesterArray(semsRaw.BBALLB, 10),
    };
    const extraSuppByProg = {
      LLB: sanitizeSemesterArray(extraRaw.LLB, 6),
      BALLB: sanitizeSemesterArray(extraRaw.BALLB, 10),
      BBALLB: sanitizeSemesterArray(extraRaw.BBALLB, 10),
    };
    if (
      semsByProg.LLB.length === 0 &&
      semsByProg.BALLB.length === 0 &&
      semsByProg.BBALLB.length === 0 &&
      extraSuppByProg.LLB.length === 0 &&
      extraSuppByProg.BALLB.length === 0 &&
      extraSuppByProg.BBALLB.length === 0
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
    if (affectedAcks.length === 0) {
      syncRegistrationsAndMatchPayments(id, actor.username);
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

      db.prepare('UPDATE exam_notifications SET status = ?, updated_at = ? WHERE id = ?').run(
        nextStatus,
        new Date().toISOString(),
        id,
      );
      if (nextStatus === 'open') {
        syncRegistrationsAndMatchPayments(id, actor.username);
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

  app.post(
    '/api/exam-notifications/:id/reconcile-payments',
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
      if (notif.status === 'closed') {
        res.status(400).json({
          ok: false,
          error: 'Notification is closed; its payment allocations are frozen. Re-open it or use an explicit admin adjustment.',
        });
        return;
      }
      syncRegistrationsAndMatchPayments(notificationId, actor.username);
      const payload = buildNotificationCandidatesPayload(notif, { skipAutoSync: true });
      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'EXAM_PAYMENTS_RECONCILED',
        target: notificationId,
        details: `Reconciled exam fee counter receipts against "${notif.title}"`,
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true, ...payload });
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
        syncRegistrationsAndMatchPayments(id, actor.username);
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
    const payload = buildNotificationCandidatesPayload(notification);
    res.json({ ok: true, ...payload });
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

      syncRegistrationsAndMatchPayments(notificationId, actor.username);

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
