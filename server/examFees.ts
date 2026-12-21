import crypto from 'node:crypto';
import type { Express, NextFunction, Request, Response } from 'express';
import { db, runInTransaction, writeAuditLog } from './db.ts';
import {
  reconcileAllOpenNotificationsForExamFees,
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
  ExamFeeHead,
  ExamFeeRecord,
  ExamFeesSummaryBucket,
  ExamFeesSummaryResponse,
  ExamFeeTimingClassification,
  ExamFeeType,
} from '../src/types/academic.ts';

const NUMERIC_REG = /^\d{8,14}$/;

const VALID_EXAM_FEE_HEAD_MAP = new Map<string, { head: ExamFeeHead; defaultType: ExamFeeType }>([
  ['exam fee', { head: 'Exam Fee', defaultType: 'Regular' }],
  ['ug exam fee', { head: 'UG Exam Fee', defaultType: 'Regular' }],
  ['ug supply fee', { head: 'UG Supply Fee', defaultType: 'Supplementary' }],
]);

interface DbExamFeeRow {
  id: string;
  receipt_id: string;
  receipt_no: string;
  receipt_date: string;
  academic_year: string;
  fee_head: ExamFeeHead;
  fee_type: ExamFeeType;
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

export function normalizeFeeDateIso(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (dmy) {
    const dd = dmy[1].padStart(2, '0');
    const mm = dmy[2].padStart(2, '0');
    const yyyy = dmy[3];
    if (Number(mm) >= 1 && Number(mm) <= 12 && Number(dd) >= 1 && Number(dd) <= 31) {
      return `${yyyy}-${mm}-${dd}`;
    }
  }
  return '';
}

function loadActiveStudentMatchMap(): Map<string, { id: string; regNo: string; course: string; batch: string }> {
  const rows = db
    .prepare('SELECT id, reg_no, course, batch FROM students WHERE deleted = 0')
    .all() as unknown as Array<{ id: string; reg_no: string; course: string; batch: string }>;
  const map = new Map<string, { id: string; regNo: string; course: string; batch: string }>();
  for (const r of rows) {
    const key = cleanFeeRollNo(r.reg_no);
    if (key) {
      map.set(key, { id: r.id, regNo: r.reg_no, course: r.course, batch: r.batch });
    }
  }
  return map;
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
       WHERE efa.status = 'active' AND en.deleted_at IS NULL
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
  return map;
}

function mapDbExamFeeRow(
  row: DbExamFeeRow,
  studentMap: Map<string, { id: string; regNo: string; course: string; batch: string }>,
  allocMap: Map<string, ExamFeeAllocationSummary[]>,
): ExamFeeRecord {
  const stuMatch = studentMap.get(cleanFeeRollNo(row.roll_no));
  const isMatched = Boolean(stuMatch);
  const normCourse = stuMatch?.course
    ? normProgramme(stuMatch.course, stuMatch.regNo)
    : row.course
      ? normProgramme(row.course, row.roll_no)
      : '';
  const normBatch = stuMatch?.batch
    ? normalizeBatchLabel(stuMatch.batch, normCourse, stuMatch.regNo)
    : normalizeBatchLabel(row.batch, normCourse, row.roll_no);

  const amount = Number(row.amount) || 0;
  const allocations = allocMap.get(row.id) || [];
  const allocatedAmount = Number(
    allocations.reduce((sum, a) => sum + (Number(a.allocatedAmount) || 0), 0).toFixed(2),
  );
  const unallocatedAmount = Math.max(0, Number((amount - allocatedAmount).toFixed(2)));
  const isOverpaid = allocatedAmount > 0.009 && unallocatedAmount > 0.009;
  const capture: ExamFeeCaptureMode =
    String(row.capture || '').toLowerCase() === 'resync' ? 'resync' : 'live';

  return {
    id: row.id,
    receiptId: row.receipt_id,
    receiptNo: row.receipt_no,
    receiptDate: row.receipt_date,
    academicYear: normalizeAcademicYear(row.academic_year, row.receipt_date),
    feeHead: row.fee_head,
    feeType: row.fee_type,
    amount,
    paymentMode: row.payment_mode,
    paymentRef: row.payment_ref,
    counter: row.counter,
    rollNo: row.roll_no,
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
    syncedAt: row.synced_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listExamFeeRecords(): { items: ExamFeeRecord[]; lastSynced: string | null } {
  const rows = db
    .prepare('SELECT * FROM exam_fees ORDER BY receipt_date DESC, updated_at DESC')
    .all() as unknown as DbExamFeeRow[];
  const studentMap = loadActiveStudentMatchMap();
  const allocMap = loadActiveAllocationsByFeeId();
  const items = rows.map((row) => mapDbExamFeeRow(row, studentMap, allocMap));
  let lastSynced: string | null = null;
  for (const item of items) {
    const candidate = item.syncedAt || item.updatedAt;
    if (candidate && (!lastSynced || candidate > lastSynced)) {
      lastSynced = candidate;
    }
  }
  return { items, lastSynced };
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
  app.post('/api/exam-fees', (req: Request, res: Response) => {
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
      const studentMap = loadActiveStudentMatchMap();
      const nowIso = new Date().toISOString();
      let ignored = 0;
      let invalid = 0;
      let unmatched = 0;

      interface PreparedFeeRow {
        id: string;
        receiptId: string;
        receiptNo: string;
        receiptDate: string;
        academicYear: string;
        feeHead: ExamFeeHead;
        feeType: ExamFeeType;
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
      }

      const toUpsert = new Map<string, PreparedFeeRow>();

      for (const rawItem of body.items) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
          invalid++;
          continue;
        }
        const item = rawItem as Record<string, unknown>;
        const headRaw = truncateStr(item.fee_head, 60).replace(/\s+/g, ' ');
        const headSpec = VALID_EXAM_FEE_HEAD_MAP.get(headRaw.toLowerCase());
        if (!headSpec) {
          ignored++;
          continue;
        }

        const rawReceiptId = truncateStr(item.receipt_id, 64);
        const receiptNo = truncateStr(item.receipt_no, 64);
        const receiptId = rawReceiptId || (receiptNo ? `rno_${receiptNo}` : '');
        const rollNo = truncateStr(item.roll_no, 32).replace(/\s+/g, '');
        if (!receiptId || !rollNo) {
          invalid++;
          continue;
        }

        const receiptDate = normalizeFeeDateIso(item.receipt_date);
        const academicYear = normalizeAcademicYear(truncateStr(item.academic_year, 24), receiptDate);
        const feeTypeRaw = truncateStr(item.fee_type, 24).toLowerCase();
        const feeType: ExamFeeType =
          feeTypeRaw === 'supplementary'
            ? 'Supplementary'
            : feeTypeRaw === 'regular'
              ? 'Regular'
              : headSpec.defaultType;

        const parsedAmount = Number(item.amount);
        const amount = Number.isFinite(parsedAmount) && parsedAmount >= 0
          ? Number(parsedAmount.toFixed(2))
          : 0;

        const itemCaptureRaw = truncateStr(item.capture, 20).toLowerCase();
        const capture: ExamFeeCaptureMode =
          itemCaptureRaw === 'resync'
            ? 'resync'
            : itemCaptureRaw === 'live'
              ? 'live'
              : defaultCapture;

        const stuMatch = studentMap.get(cleanFeeRollNo(rollNo));
        const rawCourse = truncateStr(item.course, 80);
        const rawBatch = truncateStr(item.batch, 32);
        const normCourse = stuMatch?.course
          ? normProgramme(stuMatch.course, stuMatch.regNo)
          : rawCourse || NUMERIC_REG.test(rollNo)
            ? normProgramme(rawCourse, rollNo)
            : '';
        const normBatch = stuMatch?.batch
          ? normalizeBatchLabel(stuMatch.batch, normCourse, stuMatch.regNo)
          : normalizeBatchLabel(rawBatch, normCourse, rollNo);

        const compositeKey = `${receiptId}::${headSpec.head}`;
        const rowId = `ef_${crypto.createHash('sha256').update(compositeKey).digest('hex').slice(0, 24)}`;

        if (!stuMatch) unmatched++;

        toUpsert.set(compositeKey, {
          id: rowId,
          receiptId,
          receiptNo,
          receiptDate,
          academicYear,
          feeHead: headSpec.head,
          feeType,
          amount,
          paymentMode: truncateStr(item.payment_mode, 40),
          paymentRef: truncateStr(item.payment_ref, 120),
          counter: truncateStr(item.counter, 60),
          rollNo,
          studentName: truncateStr(item.student_name, 120),
          fatherName: truncateStr(item.father_name, 120),
          course: normCourse,
          batch: normBatch,
          feeStudentId: truncateStr(item.fee_student_id, 40),
          matchedStudentId: stuMatch ? stuMatch.id : '',
          matched: stuMatch ? 1 : 0,
          capture,
        });
      }

      if (toUpsert.size > 0) {
        // Re-sending the same receipt updates metadata & synced_at without touching existing allocations.
        // received_at keeps the original server receipt timestamp once recorded.
        const upsertStmt = db.prepare(`
          INSERT INTO exam_fees (
            id, receipt_id, receipt_no, receipt_date, academic_year,
            fee_head, fee_type, amount, payment_mode, payment_ref,
            counter, roll_no, student_name, father_name, course,
            batch, fee_student_id, matched_student_id, matched, source,
            capture, received_at, synced_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(receipt_id, fee_head) DO UPDATE SET
            receipt_no = excluded.receipt_no,
            receipt_date = excluded.receipt_date,
            academic_year = excluded.academic_year,
            fee_type = excluded.fee_type,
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
            matched_student_id = excluded.matched_student_id,
            matched = excluded.matched,
            source = excluded.source,
            capture = CASE
              WHEN excluded.capture = 'resync' THEN 'resync'
              ELSE exam_fees.capture
            END,
            received_at = CASE
              WHEN exam_fees.received_at != '' THEN exam_fees.received_at
              ELSE excluded.received_at
            END,
            synced_at = excluded.synced_at,
            updated_at = excluded.updated_at
        `);

        runInTransaction(() => {
          for (const row of toUpsert.values()) {
            upsertStmt.run(
              row.id,
              row.receiptId,
              row.receiptNo,
              row.receiptDate,
              row.academicYear,
              row.feeHead,
              row.feeType,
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
              nowIso,
              nowIso,
              nowIso,
              nowIso,
            );
          }

          writeAuditLog({
            actorId: null,
            actorUsername: source,
            actorRole: 'integration',
            action: 'EXAM_FEES_SYNCED',
            target: `${toUpsert.size} receipt item(s)`,
            details: `Synced ${toUpsert.size} exam fee item(s) [capture=${defaultCapture}] from ${source} (${unmatched} unmatched, ${ignored} ignored).`,
            ipAddress: extractClientIp(req),
          });
        });
      }

      let reconciledNotifications = 0;
      if (toUpsert.size > 0) {
        try {
          reconciledNotifications = reconcileAllOpenNotificationsForExamFees(source);
          if (reconciledNotifications === 0) {
            refreshExamFeeClassifications();
          }
        } catch {
          // Non-fatal: receipts are saved and can be reconciled manually
        }
      }

      res.json({
        ok: true,
        received: body.items.length,
        upserted: toUpsert.size,
        ignored,
        invalid,
        unmatched,
        reconciledNotifications,
        capture: defaultCapture,
        lastSynced: nowIso,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to store exam fee records.',
      });
    }
  });

  app.get('/api/exam-fees', requireAuth, requirePermission('canView'), (req: Request, res: Response) => {
    try {
      const { items, lastSynced } = listExamFeeRecords();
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
      const qType = truncateStr(req.query.fee_type, 24);
      const qHead = truncateStr(req.query.fee_head, 60);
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
      const { items, lastSynced } = listExamFeeRecords();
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
}
