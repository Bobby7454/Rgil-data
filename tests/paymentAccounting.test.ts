import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after, before } from 'node:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type {
  EligibilityApiResponse,
  ExamFeeRecord,
  ExamNotificationCandidatesResponse,
  ExamNotificationRecord,
  FeeAllocationTargetOption,
  PaperResultRecord,
  ReconcilePreviewResult,
  StudentRecord,
} from '../src/types/academic.ts';
import {
  classifyExamFeeReceipt,
  computeNotificationPaymentWindow,
  isDateInPaymentWindow,
} from '../src/utils/examLogic.ts';

const tempDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-pay-acct-'));
process.env.DB_PATH = path.join(tempDbDir, 'rgil-pay-acct.sqlite');

let baseUrl = '';
let server: http.Server | null = null;
let dbRef: typeof import('../server/db.ts').db;
let examFeesMod: typeof import('../server/examFees.ts');
let examNotifsMod: typeof import('../server/examNotifications.ts');

const TEST_ACTOR = {
  id: 'usr_test_admin',
  username: 'admin',
  role: 'super_admin' as const,
  permissions: {
    canView: true,
    canAdd: true,
    canEdit: true,
    canDelete: true,
    canBulkUpload: true,
    canAknuSync: true,
    canExport: true,
  },
};

function makeStudent(
  overrides: Partial<StudentRecord> & { id: string; regNo: string; fullName: string },
): StudentRecord {
  return {
    admissionNo: '',
    course: 'LL.B. (3-Year)',
    batch: '2024–27',
    status: 'Provisional',
    cgpa: 7.0,
    percentage: 70,
    studentClass: 'First Class',
    semestersEntered: 4,
    totalSemesters: 6,
    arrearsCount: 0,
    lawcetHallTicket: '',
    lawcetRank: 0,
    admissionCategory: 'Convener',
    scholarship: 'None',
    gender: 'Female',
    dob: '2003-01-01',
    age: 23,
    bloodGroup: 'O+',
    caste: 'OC',
    subCaste: '',
    aadhaarMasked: 'XXXX-XXXX-1234',
    apaarId: '',
    fatherName: 'Parent Name',
    motherName: 'Mother Name',
    parentMobile: '9999999999',
    occupation: '',
    doorStreet: '',
    areaMandal: '',
    district: 'Kakinada',
    state: 'Andhra Pradesh',
    pinCode: '533001',
    mobile: '9999999999',
    email: 'student@example.com',
    interInstitution: '',
    interBoardYear: '',
    interGroup: '',
    interMarks: '',
    interPercentage: '',
    sscSchool: '',
    sscBoardYear: '',
    sscMedium: '',
    sscHallTicket: '',
    sscGpa: '',
    flaggedIssue: '',
    lastSynced: '',
    deleted: false,
    ...overrides,
  };
}

function makeResult(
  overrides: Partial<PaperResultRecord> & {
    id: string;
    studentId: string;
    regNo: string;
    semester: number;
    paperCode: string;
    subject: string;
  },
): PaperResultRecord {
  const status = overrides.status ?? 'Pass';
  return {
    studentName: 'Test Student',
    course: 'LL.B. (3-Year)',
    session: 'Mar 2026',
    internalMarks: 15,
    externalMarks: 45,
    totalMarks: 60,
    credits: 6,
    grade: status === 'Fail' ? 'F' : 'C',
    gradePoint: status === 'Fail' ? 0 : 6,
    status,
    attempts: 1,
    clearedThrough: status === 'Pass' ? 'Regular' : 'Not cleared',
    clearedDate: status === 'Pass' ? '2026-04-01' : '',
    ...overrides,
  };
}

function insertStudent(stu: StudentRecord): void {
  const now = new Date().toISOString();
  dbRef
    .prepare(
      `INSERT INTO students (id, reg_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    )
    .run(stu.id, stu.regNo, stu.course, stu.batch, stu.status, JSON.stringify(stu), 'usr_test_admin', now, now);
}

function insertResult(res: PaperResultRecord): void {
  const now = new Date().toISOString();
  dbRef
    .prepare(
      `INSERT INTO results (id, student_id, reg_no, semester, paper_code, status, data_json, owner_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      res.id,
      res.studentId,
      res.regNo,
      res.semester,
      res.paperCode,
      res.status,
      JSON.stringify(res),
      'usr_test_admin',
      now,
      now,
    );
}

function insertBatchSemester(params: {
  id: string;
  programme: string;
  courseKey: 'LLB' | 'BALLB';
  batch: string;
  currentSemester: number;
}): void {
  const now = new Date().toISOString();
  dbRef
    .prepare(
      `INSERT INTO batch_semester_progress (
        id, programme, course_key, batch, current_semester, additional_semesters_json,
        highest_result_semester, confirmed, history_json, updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, '[]', ?, 1, '[]', 'admin', ?)
      ON CONFLICT(course_key, batch) DO UPDATE SET
        current_semester = excluded.current_semester,
        confirmed = 1,
        updated_at = excluded.updated_at`,
    )
    .run(
      params.id,
      params.programme,
      params.courseKey,
      params.batch,
      params.currentSemester,
      Math.max(0, params.currentSemester - 1),
      now,
    );
}

async function apiJson<T = Record<string, unknown>>(
  urlPath: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; skipAuth?: boolean } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init.skipAuth ? {} : { 'x-test-auth': '1' }),
    ...(init.headers || {}),
  };
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: init.method || 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function pushReceipts(params: {
  items: Array<Record<string, unknown>>;
  capture?: 'live' | 'resync';
}) {
  return apiJson<{
    ok: boolean;
    received: number;
    upserted: number;
    ignored: number;
    invalid: number;
    unmatched: number;
    reconciledNotifications: number;
    capture: string;
    lastSynced: string;
    error?: string;
  }>('/api/exam-fees', {
    method: 'POST',
    skipAuth: true,
    headers: { 'x-api-key': 'test-counter-key' },
    body: {
      source: 'fee-counter',
      ...(params.capture ? { capture: params.capture } : {}),
      items: params.items,
    },
  });
}

async function fetchReceipts(rollNo?: string): Promise<ExamFeeRecord[]> {
  const q = rollNo ? `?roll_no=${encodeURIComponent(rollNo)}` : '';
  const res = await apiJson<{ ok: boolean; items: ExamFeeRecord[] }>(`/api/exam-fees${q}`);
  assert.equal(res.status, 200);
  return res.data.items;
}

before(async () => {
  const dbMod = await import('../server/db.ts');
  dbRef = dbMod.db;
  examFeesMod = await import('../server/examFees.ts');
  examNotifsMod = await import('../server/examNotifications.ts');

  const app = express();
  app.use(express.json({ limit: '5mb' }));

  const requireAuth = (req: Request, res: Response, next: NextFunction) => {
    if (req.headers['x-test-auth'] !== '1') {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    (req as Request & { authUser?: typeof TEST_ACTOR }).authUser = TEST_ACTOR;
    next();
  };
  const requirePermission = () => (_req: Request, _res: Response, next: NextFunction) => next();
  const extractClientIp = () => '127.0.0.1';
  const verifyExamFeeApiKey = (req: Request) => {
    const k = String(req.headers['x-api-key'] || '');
    return k === 'test-counter-key'
      ? ({ ok: true } as const)
      : ({ ok: false, status: 401, error: 'Unauthorized' } as const);
  };

  examFeesMod.registerExamFeeRoutes({
    app,
    requireAuth,
    requirePermission,
    extractClientIp,
    verifyExamFeeApiKey,
  });

  examNotifsMod.registerExamNotificationRoutes({
    app,
    requireAuth,
    requirePermission,
    extractClientIp,
    verifyExamFeeApiKey,
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server!.address();
      assert.ok(addr && typeof addr === 'object');
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  insertBatchSemester({
    id: 'bp_llb_2024_acct',
    programme: 'LL.B. (3-Year)',
    courseKey: 'LLB',
    batch: '2024–27',
    currentSemester: 5,
  });

  const stu1 = makeStudent({
    id: 'stu_acct_1',
    regNo: '249028400101',
    fullName: 'Kavya Accounting One',
    course: 'LL.B. (3-Year)',
    batch: '2024–27',
  });
  insertStudent(stu1);
  // Two arrear papers in Sem 1 and Sem 3 for fee-head separation & ascending semester tests
  insertResult(
    makeResult({
      id: 'res_acct_s1_01',
      studentId: stu1.id,
      regNo: stu1.regNo,
      semester: 1,
      paperCode: 'LLB-S1-01',
      subject: 'Law of Contracts-I',
      status: 'Fail',
      externalMarks: 10,
      totalMarks: 25,
    }),
  );
  insertResult(
    makeResult({
      id: 'res_acct_s3_01',
      studentId: stu1.id,
      regNo: stu1.regNo,
      semester: 3,
      paperCode: 'LLB-S3-01',
      subject: 'Jurisprudence',
      status: 'Fail',
      externalMarks: 12,
      totalMarks: 27,
    }),
  );

  const stu2 = makeStudent({
    id: 'stu_acct_2',
    regNo: '249028400102',
    fullName: 'Ravi Accounting Two',
    course: 'LL.B. (3-Year)',
    batch: '2024–27',
  });
  insertStudent(stu2);

  const stu3 = makeStudent({
    id: 'stu_acct_3',
    regNo: '249028400103',
    fullName: 'Meera Accounting Three',
    course: 'LL.B. (3-Year)',
    batch: '2024–27',
  });
  insertStudent(stu3);
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  fs.rmSync(tempDbDir, { recursive: true, force: true });
});

test('1 & 4. Payment window helper respects manual applyFrom and highest fine date', () => {
  const unconfigured = computeNotificationPaymentWindow({
    applyFrom: '',
    lastDateNoFine: '2026-11-10',
    lastDateWithFine: '2026-11-20',
    feeSchedule: null,
  });
  assert.equal(unconfigured.isConfigured, false);
  assert.equal(isDateInPaymentWindow('2026-11-12', unconfigured), false);

  const withTiers = computeNotificationPaymentWindow({
    applyFrom: '2026-10-15',
    lastDateNoFine: '2026-11-04',
    lastDateWithFine: '2026-11-13',
    feeSchedule: {
      id: 'sched_w',
      notificationId: 'notif_w',
      regularFeePerSemester: 1000,
      supplementaryTier1Fee: 500,
      supplementaryTier2Fee: 750,
      supplementaryTier3PlusFee: 1000,
      supplementarySeminarFlatFee: 1000,
      improvementFee: null,
      otherFees: [],
      updatedBy: 'admin',
      updatedAt: '2026-10-15T00:00:00.000Z',
      lateFeeTiers: [
        { label: 'Fine 1000', fromDate: '2026-11-05', toDate: '2026-11-09', amount: 1000 },
        { label: 'Special Fine', fromDate: '2026-11-14', toDate: '2026-12-07', amount: 5000 },
      ],
    },
  });
  assert.equal(withTiers.isConfigured, true);
  assert.equal(withTiers.applyFrom, '2026-10-15');
  assert.equal(withTiers.endDate, '2026-12-07');
  assert.equal(isDateInPaymentWindow('2026-10-14', withTiers), false);
  assert.equal(isDateInPaymentWindow('2026-10-15', withTiers), true);
  assert.equal(isDateInPaymentWindow('2026-12-07', withTiers), true);
  assert.equal(isDateInPaymentWindow('2026-12-08', withTiers), false);

  // Timing & receipt classification checks
  const liveCls = classifyExamFeeReceipt({
    receiptDate: '2026-10-20',
    receivedAt: '2026-10-20T10:00:00.000Z',
    capture: 'live',
    totalAmount: 1000,
    allocatedAmount: 0,
    openWindows: [withTiers],
  });
  assert.equal(liveCls.timingClassification, 'Live');
  assert.equal(liveCls.classification, 'Unallocated');

  const lagCls = classifyExamFeeReceipt({
    receiptDate: '2026-10-20',
    receivedAt: '2026-10-25T10:00:00.000Z',
    capture: 'live',
    totalAmount: 1000,
    allocatedAmount: 0,
    openWindows: [withTiers],
  });
  assert.equal(lagCls.timingClassification, 'Backfilled');
  assert.equal(lagCls.classification, 'Unallocated');

  const histCls = classifyExamFeeReceipt({
    receiptDate: '2026-09-10',
    receivedAt: '2026-10-20T10:00:00.000Z',
    capture: 'resync',
    totalAmount: 1000,
    allocatedAmount: 0,
    openWindows: [withTiers],
  });
  assert.equal(histCls.timingClassification, 'Historical');
  assert.equal(histCls.classification, 'Historical');
});

test('2, 6, 7. Notification without applyFrom never auto-matches; POST /api/exam-fees handles capture modes and unknown fields safely', async () => {
  // Create open notification WITHOUT applyFrom
  const noWinRes = await apiJson<{ ok: boolean; notification: ExamNotificationRecord }>(
    '/api/exam-notifications',
    {
      method: 'POST',
      body: {
        reference: 'ANUR/2026/NOWIN',
        title: 'Unconfigured Window Exam',
        sessionLabel: 'Dec 2026',
        semestersByProgramme: { LLB: [1, 3, 5], BALLB: [], BBALLB: [] },
        optionalPapersByTarget: { 'LLB:5': 'LLB-S5-05A' },
        confirmOptionalPapers: true,
        status: 'open',
        lastDateNoFine: '2026-11-15',
        lastDateWithFine: '2026-11-25',
      },
    },
  );
  assert.equal(noWinRes.status, 201);
  assert.equal(noWinRes.data.notification.paymentWindow?.isConfigured, false);

  // Push receipt WITH unknown extra fields + no applyFrom set on any open notification -> never matches!
  const push1 = await pushReceipts({
    capture: 'live',
    items: [
      {
        receipt_id: 'RCPT-HIST-OLD-1',
        receipt_no: 'R-9001',
        receipt_date: '2026-05-10',
        academic_year: '2025-26',
        fee_head: 'Exam Fee',
        fee_type: 'Regular',
        amount: 1000,
        payment_mode: 'UPI',
        payment_ref: 'TXN-HIST-1',
        counter: 'C1',
        roll_no: '249028400101',
        student_name: 'Kavya Accounting One',
        unknown_counter_tag: 'ignored-safely',
        nested_meta: { foo: 'bar' },
      },
    ],
  });
  assert.equal(push1.status, 200);
  assert.equal(push1.data.upserted, 1);

  // Reconcile explicitly on unconfigured-window notification -> still 0 paid
  const recNoWin = await apiJson<{
    ok: boolean;
    combined: Array<{ studentId: string; feePaid: number; overallStatus: string }>;
  }>(`/api/exam-notifications/${noWinRes.data.notification.id}/reconcile-payments`, {
    method: 'POST',
    body: {},
  });
  assert.equal(recNoWin.status, 200);
  const kNoWin = recNoWin.data.combined.find((c) => c.studentId === 'stu_acct_1')!;
  assert.equal(kNoWin.feePaid, 0);
  assert.equal(kNoWin.overallStatus, 'Not Paid');

  const receipts = await fetchReceipts('249028400101');
  const oldRcpt = receipts.find((r) => r.receiptId === 'RCPT-HIST-OLD-1')!;
  assert.equal(oldRcpt.classification, 'Historical');
  assert.equal(oldRcpt.timingClassification, 'Historical');
  assert.equal(oldRcpt.allocatedAmount, 0);

  // Close the unconfigured notification cleanly before subsequent tests
  await apiJson(`/api/exam-notifications/${noWinRes.data.notification.id}/status`, {
    method: 'PATCH',
    body: { status: 'closed' },
  });
});

test('1, 3, 5, 8, 9. Windowed matching, fee-head separation, ascending order, no surplus dump, idempotent re-send, and explicit manual attach of early payment', async () => {
  // Create Open Notification A with Payment Window 2026-10-15 -> 2026-11-30 (highest fine tier)
  const notifARes = await apiJson<{ ok: boolean; notification: ExamNotificationRecord }>(
    '/api/exam-notifications',
    {
      method: 'POST',
      body: {
        reference: 'ANUR/2026/WIN-A',
        title: 'Windowed Exam A',
        sessionLabel: 'Dec 2026',
        semestersByProgramme: { LLB: [1, 3, 5], BALLB: [], BBALLB: [] },
        optionalPapersByTarget: { 'LLB:5': 'LLB-S5-05A' },
        confirmOptionalPapers: true,
        status: 'open',
        applyFrom: '2026-10-15',
        lastDateNoFine: '2026-11-05',
        lastDateWithFine: '2026-11-15',
        feeSchedule: {
          regularFeePerSemester: 1000,
          supplementaryTier1Fee: 500,
          supplementaryTier2Fee: 750,
          supplementaryTier3PlusFee: 1000,
          supplementarySeminarFlatFee: 1000,
          lateFeeTiers: [
            { id: 't_high', label: 'High Fine', fromDate: '2026-11-16', toDate: '2026-11-30', amount: 5000 },
          ],
        },
      },
    },
  );
  assert.equal(notifARes.status, 201);
  const notifA = notifARes.data.notification;
  assert.equal(notifA.paymentWindow?.applyFrom, '2026-10-15');
  assert.equal(notifA.paymentWindow?.endDate, '2026-11-30');
  assert.equal(notifA.paymentWindow?.isConfigured, true);

  // Verify old receipt RCPT-HIST-OLD-1 (2026-05-10) is STILL Historical & NOT matched!
  const beforeCandA = await apiJson<{
    ok: boolean;
    combined: Array<{ studentId: string; feePaid: number; overallStatus: string }>;
  }>(`/api/exam-notifications/${notifA.id}/candidates`);
  assert.equal(beforeCandA.data.combined.find((c) => c.studentId === 'stu_acct_1')?.feePaid, 0);

  // Push:
  // 1) stu_acct_1 Regular ₹1500 inside window -> allocates ONLY ₹1000 to Regular Sem 5, ₹500 remains unallocated (isOverpaid=true), NEVER touches Supplementary!
  // 2) stu_acct_1 Supplementary ₹500 inside window (oldest) + ₹500 inside window (next) -> allocates Sem 1 first, then Sem 3!
  // 3) stu_acct_2 Early payment ₹1000 BEFORE applyFrom (2026-10-10) with capture='resync' -> stays Historical & NEVER auto-matches!
  // 4) stu_acct_3 In-window resync payment ₹1000 (2026-11-20 in highest fine window) -> timingClassification='Backfilled', auto-matches!
  const todayIso = new Date().toISOString().slice(0, 10);
  // Make sure receipt dates inside window test resync + overpayment + ascending order accurately
  const pushInWin = await pushReceipts({
    capture: 'live',
    items: [
      {
        receipt_id: 'RCPT-A1-OVERPAY',
        receipt_no: 'R-9101',
        receipt_date: '2026-10-20',
        academic_year: '2026-27',
        fee_head: 'Exam Fee',
        fee_type: 'Regular',
        amount: 1500,
        payment_mode: 'UPI',
        payment_ref: 'TXN-OVER-1500',
        counter: 'C1',
        roll_no: '249028400101',
        student_name: 'Kavya Accounting One',
      },
      {
        receipt_id: 'RCPT-A1-SUPP-OLD',
        receipt_no: 'R-9102',
        receipt_date: '2026-10-18',
        academic_year: '2026-27',
        fee_head: 'UG Supply Fee',
        fee_type: 'Supplementary',
        amount: 500,
        payment_mode: 'Cash',
        payment_ref: '',
        counter: 'C1',
        roll_no: '249028400101',
        student_name: 'Kavya Accounting One',
      },
      {
        receipt_id: 'RCPT-A1-SUPP-NEW',
        receipt_no: 'R-9103',
        receipt_date: '2026-10-22',
        academic_year: '2026-27',
        fee_head: 'UG Supply Fee',
        fee_type: 'Supplementary',
        amount: 500,
        payment_mode: 'UPI',
        payment_ref: 'TXN-SUPP-NEW',
        counter: 'C1',
        roll_no: '249028400101',
        student_name: 'Kavya Accounting One',
      },
      {
        receipt_id: 'RCPT-A2-EARLY',
        receipt_no: 'R-9104',
        receipt_date: '2026-10-10',
        academic_year: '2026-27',
        fee_head: 'UG Exam Fee',
        fee_type: 'Regular',
        amount: 1000,
        payment_mode: 'Cash',
        payment_ref: '',
        counter: 'C1',
        roll_no: '249028400102',
        student_name: 'Ravi Accounting Two',
        capture: 'resync',
      },
      {
        receipt_id: 'RCPT-A3-RESYNC-WIN',
        receipt_no: 'R-9105',
        receipt_date: '2026-11-20',
        academic_year: '2026-27',
        fee_head: 'Exam Fee',
        fee_type: 'Regular',
        amount: 1000,
        payment_mode: 'UPI',
        payment_ref: 'TXN-A3-1',
        counter: 'C1',
        roll_no: '249028400103',
        student_name: 'Meera Accounting Three',
        capture: 'resync',
      },
      {
        receipt_id: 'RCPT-TODAY-LIVE',
        receipt_no: 'R-9106',
        receipt_date: todayIso,
        academic_year: '2026-27',
        fee_head: 'Exam Fee',
        fee_type: 'Regular',
        amount: 1000,
        payment_mode: 'UPI',
        payment_ref: 'TXN-LIVE-TODAY',
        counter: 'C1',
        roll_no: '249028400103',
        student_name: 'Meera Accounting Three',
        capture: 'live',
      },
    ],
  });
  assert.equal(pushInWin.status, 200);

  // Verify stu_acct_1 allocations: Regular capped at 1000, Supp Sem 1 gets OLD, Supp Sem 3 gets NEW
  const candRes = await apiJson<{
    ok: boolean;
    combined: Array<{
      studentId: string;
      feeDue: number;
      feePaid: number;
      overallStatus: string;
      regularComponent?: {
        registrationId: string;
        feeDue: number;
        feePaid: number;
        registrationStatus: string;
        allocatedReceipts?: Array<{ receiptNo: string; allocatedAmount: number }>;
      };
      supplementaryComponents: Array<{
        registrationId: string;
        semester: number;
        feeDue: number;
        feePaid: number;
        registrationStatus: string;
        allocatedReceipts?: Array<{ receiptNo: string; allocatedAmount: number }>;
      }>;
    }>;
  }>(`/api/exam-notifications/${notifA.id}/candidates`);
  assert.equal(candRes.status, 200);

  const cStu1 = candRes.data.combined.find((c) => c.studentId === 'stu_acct_1')!;
  assert.equal(cStu1.regularComponent?.feeDue, 1000);
  assert.equal(cStu1.regularComponent?.feePaid, 1000, 'Overpayment must cap at feeDue=1000');
  assert.equal(cStu1.regularComponent?.registrationStatus, 'Acknowledged');
  assert.equal(cStu1.supplementaryComponents[0].semester, 1);
  assert.equal(cStu1.supplementaryComponents[0].allocatedReceipts?.[0]?.receiptNo, 'R-9102');
  assert.equal(cStu1.supplementaryComponents[1].semester, 3);
  assert.equal(cStu1.supplementaryComponents[1].allocatedReceipts?.[0]?.receiptNo, 'R-9103');
  assert.equal(cStu1.overallStatus, 'Acknowledged');

  // Verify overpayment receipt breakdown on GET /api/exam-fees
  const stu1Receipts = await fetchReceipts('249028400101');
  const overpayRcpt = stu1Receipts.find((r) => r.receiptId === 'RCPT-A1-OVERPAY')!;
  assert.equal(overpayRcpt.amount, 1500);
  assert.equal(overpayRcpt.allocatedAmount, 1000);
  assert.equal(overpayRcpt.unallocatedAmount, 500);
  assert.equal(overpayRcpt.isOverpaid, true);
  assert.equal(overpayRcpt.classification, 'Allocated');
  assert.equal(overpayRcpt.allocations?.length, 1);

  // Verify stu_acct_2 early payment was NOT auto-matched & is Historical
  const cStu2Before = candRes.data.combined.find((c) => c.studentId === 'stu_acct_2')!;
  assert.equal(cStu2Before.feePaid, 0);
  assert.equal(cStu2Before.overallStatus, 'Not Paid');
  const stu2Receipts = await fetchReceipts('249028400102');
  const earlyRcpt = stu2Receipts[0];
  assert.equal(earlyRcpt.classification, 'Historical');
  assert.equal(earlyRcpt.timingClassification, 'Historical');

  // Verify stu_acct_3 resync receipt inside highest fine window auto-matched with timingClassification='Backfilled'
  const cStu3 = candRes.data.combined.find((c) => c.studentId === 'stu_acct_3')!;
  assert.equal(cStu3.feePaid, 1000);
  assert.equal(cStu3.overallStatus, 'Acknowledged');
  const stu3Receipts = await fetchReceipts('249028400103');
  const resyncWinRcpt = stu3Receipts.find((r) => r.receiptId === 'RCPT-A3-RESYNC-WIN')!;
  assert.equal(resyncWinRcpt.timingClassification, 'Backfilled');
  assert.equal(resyncWinRcpt.classification, 'Allocated');

  // Re-sending exact same receipts must keep allocations intact without double counting or reset
  const allocCountBefore = (
    dbRef.prepare(`SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE status = 'active'`).get() as { cnt: number }
  ).cnt;
  await pushReceipts({
    capture: 'live',
    items: [
      {
        receipt_id: 'RCPT-A1-OVERPAY',
        receipt_no: 'R-9101',
        receipt_date: '2026-10-20',
        academic_year: '2026-27',
        fee_head: 'Exam Fee',
        fee_type: 'Regular',
        amount: 1500,
        payment_mode: 'UPI',
        payment_ref: 'TXN-OVER-1500',
        counter: 'C1',
        roll_no: '249028400101',
        student_name: 'Kavya Accounting One',
      },
    ],
  });
  await apiJson(`/api/exam-notifications/${notifA.id}/reconcile-payments`, { method: 'POST', body: {} });
  const allocCountAfter = (
    dbRef.prepare(`SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE status = 'active'`).get() as { cnt: number }
  ).cnt;
  assert.equal(allocCountAfter, allocCountBefore);

  // Explicit admin attach of stu_acct_2 early payment: empty reason -> 400; valid reason -> 201 + audit_logs!
  const stu2RegId = cStu2Before.regularComponent!.registrationId;
  const attachNoReason = await apiJson('/api/exam-fee-allocations/attach', {
    method: 'POST',
    body: { examFeeId: earlyRcpt.id, registrationId: stu2RegId, reason: '   ' },
  });
  assert.equal(attachNoReason.status, 400);

  const attachOk = await apiJson<{ ok: boolean; allocation: { id: string; allocatedAmount: number } }>(
    '/api/exam-fee-allocations/attach',
    {
      method: 'POST',
      body: {
        examFeeId: earlyRcpt.id,
        registrationId: stu2RegId,
        reason: 'Student paid 5 days early at college counter with Principal approval',
      },
    },
  );
  assert.equal(attachOk.status, 201);
  assert.equal(attachOk.data.allocation.allocatedAmount, 1000);

  const earlyAfterAttach = (await fetchReceipts('249028400102'))[0];
  assert.equal(earlyAfterAttach.classification, 'Allocated');
  assert.equal(earlyAfterAttach.historicalOverride, true);

  // Create Open Notification B with overlapping window -> consumed receipts from A MUST NOT pay B!
  const notifBRes = await apiJson<{ ok: boolean; notification: ExamNotificationRecord }>(
    '/api/exam-notifications',
    {
      method: 'POST',
      body: {
        reference: 'ANUR/2026/WIN-B',
        title: 'Notification B Should Not Reuse A Receipts',
        sessionLabel: 'Jan 2027',
        semestersByProgramme: { LLB: [5], BALLB: [], BBALLB: [] },
        optionalPapersByTarget: { 'LLB:5': 'LLB-S5-05A' },
        confirmOptionalPapers: true,
        status: 'open',
        applyFrom: '2026-10-15',
        lastDateNoFine: '2026-11-30',
        lastDateWithFine: '2026-12-10',
      },
    },
  );
  assert.equal(notifBRes.status, 201);
  const notifB = notifBRes.data.notification;
  await apiJson(`/api/exam-notifications/${notifB.id}/reconcile-payments`, { method: 'POST', body: {} });
  const candBRes = await apiJson<{
    ok: boolean;
    combined: Array<{ studentId: string; feePaid: number; overallStatus: string }>;
  }>(`/api/exam-notifications/${notifB.id}/candidates`);
  // stu_acct_2's receipt is fully consumed by A; stu_acct_1 Regular still has 500 unallocated remainder from overpay,
  // while stu_acct_2 remains Not Paid (feePaid=0) because RCPT-A2-EARLY was consumed by Notification A!
  assert.equal(candBRes.data.combined.find((c) => c.studentId === 'stu_acct_2')?.feePaid, 0);
  // Also stu_acct_3's resync receipt (1000) was fully consumed by A, so 0 for B
  assert.equal(candBRes.data.combined.find((c) => c.studentId === 'stu_acct_3')?.feePaid, 0);

  // Cleanly close B so A remains the single active open notification
  await apiJson(`/api/exam-notifications/${notifB.id}/status`, {
    method: 'PATCH',
    body: { status: 'closed' },
  });
});

test('10, 11, 12. Closing freezes notification; unlink blocks non-partial Issued ack (409), succeeds after void, logs audit_logs; eligibility API returns allocated payments only', async () => {
  const notifA = examNotifsMod.getAllExamNotifications('active').find((n) => n.reference === 'ANUR/2026/WIN-A')!;
  assert.ok(notifA);

  // Verify stu_acct_3 already received auto-issued acknowledgement; manual duplicate issue returns 409
  const autoAckRow = dbRef
    .prepare(
      `SELECT id FROM exam_acknowledgements WHERE notification_id = ? AND student_id = 'stu_acct_3' AND status = 'Issued'`,
    )
    .get(notifA.id) as { id: string } | undefined;
  assert.ok(autoAckRow?.id, 'stu_acct_3 must have auto-issued active acknowledgement');

  const ackRes = await apiJson<{ ok: boolean; error?: string }>(
    `/api/exam-notifications/${notifA.id}/acknowledgements/issue`,
    {
      method: 'POST',
      body: { studentId: 'stu_acct_3' },
    },
  );
  assert.equal(ackRes.status, 409);

  const stu3Receipts = await fetchReceipts('249028400103');
  const stu3AllocId = stu3Receipts.find((r) => r.receiptId === 'RCPT-A3-RESYNC-WIN')!.allocations![0].id;

  // Attempt unlink while non-partial Issued acknowledgement exists -> 409 CONFLICT
  const unlinkBlocked = await apiJson(`/api/exam-fee-allocations/${stu3AllocId}/unlink`, {
    method: 'POST',
    body: { reason: 'Trying to unlink while ack is active' },
  });
  assert.equal(unlinkBlocked.status, 409);

  // Void acknowledgement first, then unlink stu_acct_3 allocation -> 200 OK
  const voidRes = await apiJson(
    `/api/exam-notifications/${notifA.id}/acknowledgements/${autoAckRow.id}/void`,
    {
      method: 'POST',
      body: { reason: 'Correction required before unlink' },
    },
  );
  assert.equal(voidRes.status, 200);

  const unlinkNoReason = await apiJson(`/api/exam-fee-allocations/${stu3AllocId}/unlink`, {
    method: 'POST',
    body: { reason: '' },
  });
  assert.equal(unlinkNoReason.status, 400);

  const unlinkOk = await apiJson<{ ok: boolean }>(`/api/exam-fee-allocations/${stu3AllocId}/unlink`, {
    method: 'POST',
    body: { reason: 'Mistakenly linked receipt; detaching per office memo' },
  });
  assert.equal(unlinkOk.status, 200);

  // Verify audit log written & receipt restored to unallocated
  const unlinkAudit = dbRef
    .prepare(
      `SELECT action, details, reason FROM audit_logs WHERE action = 'EXAM_FEE_ALLOCATION_UNLINKED' AND target = ?`,
    )
    .get(stu3AllocId) as { action?: string; details?: string; reason?: string } | undefined;
  assert.equal(unlinkAudit?.action, 'EXAM_FEE_ALLOCATION_UNLINKED');
  assert.ok(unlinkAudit?.reason?.includes('Mistakenly linked receipt'));

  const stu3ReceiptsAfterUnlink = await fetchReceipts('249028400103');
  const unlinkedRcpt = stu3ReceiptsAfterUnlink.find((r) => r.receiptId === 'RCPT-A3-RESYNC-WIN')!;
  assert.equal(unlinkedRcpt.allocatedAmount, 0);
  assert.equal(unlinkedRcpt.unallocatedAmount, 1000);
  assert.equal(unlinkedRcpt.classification, 'Unallocated');

  // Check Eligibility API for stu_acct_3 (must show feePaid=0 after unlink, NOT counting historical or unlinked receipts!)
  const eligBeforeClose = await apiJson<EligibilityApiResponse>(
    '/api/exams/eligibility?roll_no=249028400103',
    { skipAuth: true, headers: { 'x-api-key': 'test-counter-key' } },
  );
  assert.equal(eligBeforeClose.status, 200);
  assert.equal(eligBeforeClose.data.regular.semesters[0].feePaid, 0);
  assert.equal(eligBeforeClose.data.combined.paidFee, 0);

  // Eligibility API for stu_acct_1 (must return strictly allocated amounts: Regular=1000, Supp=1000 total 2000, NOT 1500+1000+1000)
  const eligStu1 = await apiJson<EligibilityApiResponse>(
    '/api/exams/eligibility?roll_no=249028400101',
    { skipAuth: true, headers: { 'x-api-key': 'test-counter-key' } },
  );
  assert.equal(eligStu1.status, 200);
  assert.equal(eligStu1.data.regular.semesters[0].feePaid, 1000);
  assert.equal(eligStu1.data.combined.paidFee, 2000);

  // Close Notification A -> freezes allocations; /reconcile-payments returns 400; new receipts stay Unallocated/Historical
  const closeRes = await apiJson<{ ok: boolean; notification: ExamNotificationRecord }>(
    `/api/exam-notifications/${notifA.id}/status`,
    { method: 'PATCH', body: { status: 'closed' } },
  );
  assert.equal(closeRes.status, 200);
  assert.equal(closeRes.data.notification.status, 'closed');

  const reconcileClosed = await apiJson(`/api/exam-notifications/${notifA.id}/reconcile-payments`, {
    method: 'POST',
    body: {},
  });
  assert.equal(reconcileClosed.status, 400);

  // Closed adjustment without confirmClosedAdjustment -> 400
  const closedAttachBlocked = await apiJson('/api/exam-fee-allocations/attach', {
    method: 'POST',
    body: {
      examFeeId: unlinkedRcpt.id,
      registrationId: (
        dbRef
          .prepare(
            `SELECT id FROM exam_registrations WHERE notification_id = ? AND student_id = 'stu_acct_3' AND kind = 'Regular'`,
          )
          .get(notifA.id) as { id: string }
      ).id,
      reason: 'Late manual attach after closing',
    },
  });
  assert.equal(closedAttachBlocked.status, 400);

  // Closed adjustment WITH confirmClosedAdjustment=true + reason -> 201 OK
  const stu3RegId = (
    dbRef
      .prepare(
        `SELECT id FROM exam_registrations WHERE notification_id = ? AND student_id = 'stu_acct_3' AND kind = 'Regular'`,
      )
      .get(notifA.id) as { id: string }
  ).id;
  const closedAttachOk = await apiJson('/api/exam-fee-allocations/attach', {
    method: 'POST',
    body: {
      examFeeId: unlinkedRcpt.id,
      registrationId: stu3RegId,
      reason: 'Principal authorized closed-notification adjustment',
      confirmClosedAdjustment: true,
    },
  });
  assert.equal(closedAttachOk.status, 201);

  // Moving allocation back & verifying status
  const allocToMoveId = (closedAttachOk.data as { allocation: { id: string } }).allocation.id;
  const stu2RegId = (
    dbRef
      .prepare(
        `SELECT id FROM exam_registrations WHERE notification_id = ? AND student_id = 'stu_acct_2' AND kind = 'Regular'`,
      )
      .get(notifA.id) as { id: string }
  ).id;
  // Unlink stu2's existing allocation first (with confirmClosedAdjustment) then attach isn't needed—let's test unlink with confirmClosedAdjustment
  const closedUnlinkOk = await apiJson(`/api/exam-fee-allocations/${allocToMoveId}/unlink`, {
    method: 'POST',
    body: {
      reason: 'Reverting closed-notification test attach',
      confirmClosedAdjustment: true,
    },
  });
  assert.equal(closedUnlinkOk.status, 200);
  assert.ok(stu2RegId);
});

test('13. Existing DB pre-migration backup and non-destructive backfill preserve registrations & acknowledgements silently', () => {
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-mig-test-'));
  try {
    const dbFile = path.join(migDir, 'rgil-legacy.sqlite');
    const raw = new DatabaseSync(dbFile);
    raw.exec(`
      CREATE TABLE exam_notifications (
        id TEXT PRIMARY KEY,
        reference_no TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        session_label TEXT NOT NULL DEFAULT '',
        academic_year TEXT NOT NULL DEFAULT '',
        term TEXT NOT NULL DEFAULT '',
        exam_session TEXT NOT NULL DEFAULT '',
        semesters_by_programme_json TEXT NOT NULL DEFAULT '{}',
        extra_supplementary_json TEXT NOT NULL DEFAULT '{}',
        arrear_semesters_by_programme_json TEXT NOT NULL DEFAULT '{}',
        include_all_arrear_semesters INTEGER NOT NULL DEFAULT 0,
        max_arrear_years INTEGER NOT NULL DEFAULT 0,
        max_arrear_attempts INTEGER NOT NULL DEFAULT 0,
        start_date TEXT NOT NULL DEFAULT '',
        last_date_no_fine TEXT NOT NULL DEFAULT '',
        last_date_with_fine TEXT NOT NULL DEFAULT '',
        exam_start_date TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        file_path TEXT NOT NULL DEFAULT '',
        source_file_name TEXT NOT NULL DEFAULT '',
        source_mime_type TEXT NOT NULL DEFAULT '',
        source_file_size INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE exam_registrations (
        id TEXT PRIMARY KEY,
        notification_id TEXT NOT NULL,
        student_id TEXT NOT NULL,
        roll_no TEXT NOT NULL,
        kind TEXT NOT NULL,
        semester INTEGER NOT NULL,
        papers_snapshot_json TEXT NOT NULL DEFAULT '[]',
        fee_due REAL NOT NULL DEFAULT 0,
        fee_paid REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'Eligible',
        acknowledgement_no TEXT NOT NULL DEFAULT '',
        issued_at TEXT NOT NULL DEFAULT '',
        issued_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE exam_fees (
        id TEXT PRIMARY KEY,
        receipt_id TEXT NOT NULL,
        receipt_no TEXT NOT NULL DEFAULT '',
        receipt_date TEXT NOT NULL DEFAULT '',
        academic_year TEXT NOT NULL DEFAULT '',
        fee_head TEXT NOT NULL,
        fee_type TEXT NOT NULL,
        amount REAL NOT NULL DEFAULT 0,
        payment_mode TEXT NOT NULL DEFAULT '',
        payment_ref TEXT NOT NULL DEFAULT '',
        counter TEXT NOT NULL DEFAULT '',
        roll_no TEXT NOT NULL DEFAULT '',
        student_name TEXT NOT NULL DEFAULT '',
        father_name TEXT NOT NULL DEFAULT '',
        course TEXT NOT NULL DEFAULT '',
        batch TEXT NOT NULL DEFAULT '',
        fee_student_id TEXT NOT NULL DEFAULT '',
        matched_student_id TEXT NOT NULL DEFAULT '',
        matched INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'fee-counter',
        synced_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE exam_registration_payments (
        id TEXT PRIMARY KEY,
        registration_id TEXT NOT NULL,
        exam_fee_id TEXT NOT NULL,
        allocated_amount REAL NOT NULL DEFAULT 0,
        matched_by TEXT NOT NULL DEFAULT 'system',
        match_mode TEXT NOT NULL DEFAULT 'auto',
        created_at TEXT NOT NULL
      );
      CREATE TABLE exam_acknowledgements (
        id TEXT PRIMARY KEY,
        notification_id TEXT NOT NULL,
        student_id TEXT NOT NULL,
        roll_no TEXT NOT NULL DEFAULT '',
        acknowledgement_no TEXT NOT NULL UNIQUE,
        verification_token TEXT NOT NULL DEFAULT '',
        is_partial INTEGER NOT NULL DEFAULT 0,
        partial_reason TEXT NOT NULL DEFAULT '',
        regular_summary_json TEXT NOT NULL DEFAULT '[]',
        supplementary_summary_json TEXT NOT NULL DEFAULT '[]',
        optional_summary_json TEXT NOT NULL DEFAULT '[]',
        transaction_ids_json TEXT NOT NULL DEFAULT '[]',
        receipt_nos_json TEXT NOT NULL DEFAULT '[]',
        total_fee_due REAL NOT NULL DEFAULT 0,
        total_fee_paid REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'Issued',
        issued_by TEXT NOT NULL DEFAULT '',
        issued_at TEXT NOT NULL
      );
      INSERT INTO exam_notifications (id, title, status, created_at, updated_at)
      VALUES ('n_leg', 'Legacy Open Exam', 'open', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z');
      INSERT INTO exam_registrations (id, notification_id, student_id, roll_no, kind, semester, fee_due, fee_paid, status, acknowledgement_no, created_at, updated_at)
      VALUES ('reg_leg', 'n_leg', 'stu_leg', '249028400999', 'Regular', 3, 1000, 1000, 'Acknowledged', 'ACK-LEG-1', '2026-09-05T00:00:00Z', '2026-09-05T00:00:00Z');
      INSERT INTO exam_fees (id, receipt_id, receipt_no, receipt_date, fee_head, fee_type, amount, roll_no, matched_student_id, matched, synced_at, created_at, updated_at)
      VALUES ('fee_leg', 'R-LEG-1', 'RL-1', '2026-09-05', 'Exam Fee', 'Regular', 1000, '249028400999', 'stu_leg', 1, '2026-09-05T10:00:00Z', '2026-09-05T10:00:00Z', '2026-09-05T10:00:00Z');
      INSERT INTO exam_registration_payments (id, registration_id, exam_fee_id, allocated_amount, matched_by, match_mode, created_at)
      VALUES ('erp_leg', 'reg_leg', 'fee_leg', 1000, 'admin', 'auto', '2026-09-05T10:05:00Z');
      INSERT INTO exam_acknowledgements (id, notification_id, student_id, roll_no, acknowledgement_no, verification_token, total_fee_due, total_fee_paid, issued_at, issued_by, status)
      VALUES ('ack_leg', 'n_leg', 'stu_leg', '249028400999', 'ACK-LEG-1', 'TOK123', 1000, 1000, '2026-09-06T00:00:00Z', 'admin', 'Issued');
    `);
    raw.close();

    // Run db.ts initialization in a fresh child process against dbFile
    const probeScript = `
      import('./server/db.ts').then(({ db }) => {
        const reg = db.prepare("SELECT status, fee_paid, acknowledgement_no FROM exam_registrations WHERE id = 'reg_leg'").get();
        const ack = db.prepare("SELECT status, total_fee_paid FROM exam_acknowledgements WHERE id = 'ack_leg'").get();
        const alloc = db.prepare("SELECT exam_fee_id, registration_id, allocated_amount, status FROM exam_fee_allocations WHERE registration_id = 'reg_leg'").get();
        console.log(JSON.stringify({ reg, ack, alloc }));
      });
    `;
    const out = execFileSync(process.execPath, [...process.execArgv, '--input-type=module', '-e', probeScript], {
      cwd: process.cwd(),
      env: { ...process.env, DB_PATH: dbFile },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out.trim()) as {
      reg: { status: string; fee_paid: number; acknowledgement_no: string };
      ack: { status: string; total_fee_paid: number };
      alloc: { exam_fee_id: string; registration_id: string; allocated_amount: number; status: string };
    };

    assert.equal(parsed.reg.status, 'Acknowledged');
    assert.equal(parsed.reg.fee_paid, 1000);
    assert.equal(parsed.reg.acknowledgement_no, 'ACK-LEG-1');
    assert.equal(parsed.ack.status, 'Issued');
    assert.equal(parsed.ack.total_fee_paid, 1000);
    assert.equal(parsed.alloc.exam_fee_id, 'fee_leg');
    assert.equal(parsed.alloc.allocated_amount, 1000);
    assert.equal(parsed.alloc.status, 'active');

    // Verify atomic pre-migration backup file was created inside data/backups/
    const backupFiles = fs.readdirSync(path.join(migDir, 'backups'));
    assert.ok(backupFiles.some((f) => f.startsWith('rgil-pre-payment-accounting-') && f.endsWith('.sqlite')));
  } finally {
    fs.rmSync(migDir, { recursive: true, force: true });
  }
});

test('14. Stage 2 Reconcile Preview/Apply/Undo, real 249029700006 Historical bug cleanup, Overpaid Needs Attention, Issued Ack protection, and Allocation Targets', async () => {
  // Close any open notifications from earlier tests so isolation is clean
  const openList = dbRef
    .prepare(`SELECT id FROM exam_notifications WHERE status = 'open' AND deleted_at IS NULL`)
    .all() as Array<{ id: string }>;
  for (const row of openList) {
    await apiJson(`/api/exam-notifications/${row.id}/status`, {
      method: 'PATCH',
      body: { status: 'closed' },
    });
  }

  // Insert real-data repro students in LL.B. (3-Year) 2024–27 (Batch Sem 5)
  const stuReal = makeStudent({
    id: 'stu_real_0006',
    regNo: '249029700006',
    fullName: 'Real Repro Student 0006',
    course: 'LL.B. (3-Year)',
    batch: '2024–27',
  });
  insertStudent(stuReal);

  const stuAckProt = makeStudent({
    id: 'stu_ack_prot',
    regNo: '249029700007',
    fullName: 'Issued Ack Protected Student',
    course: 'LL.B. (3-Year)',
    batch: '2024–27',
  });
  insertStudent(stuAckProt);

  const stuPaidToUnpaid = makeStudent({
    id: 'stu_paid_unpaid',
    regNo: '249029700008',
    fullName: 'Historical Only Transition Student',
    course: 'LL.B. (3-Year)',
    batch: '2024–27',
  });
  insertStudent(stuPaidToUnpaid);

  // Create open notification initially WITHOUT applyFrom (testing missingApplyFromWarning)
  const notifCreate = await apiJson<{ ok: boolean; notification: ExamNotificationRecord }>(
    '/api/exam-notifications',
    {
      method: 'POST',
      body: {
        reference: 'ANUR/2026/STAGE2-REAL',
        title: 'AKNU 3rd and 5th Semester Dec 2026',
        sessionLabel: 'Nov / Dec 2026',
        semestersByProgramme: { LLB: [3, 5], BALLB: [], BBALLB: [] },
        optionalPapersByTarget: { 'LLB:5': 'LLB-S5-05A' },
        confirmOptionalPapers: true,
        status: 'open',
        startDate: '2026-10-13',
        lastDateNoFine: '2026-11-04',
        lastDateWithFine: '2026-11-13',
      },
    },
  );
  assert.equal(notifCreate.status, 201);
  const notif = notifCreate.data.notification;

  // Trigger initial candidate sync -> registrations created with due=1000
  const initCand = await apiJson<ExamNotificationCandidatesResponse>(
    `/api/exam-notifications/${notif.id}/candidates`,
  );
  assert.equal(initCand.status, 200);
  assert.equal(initCand.data.missingApplyFromWarning, true);
  const eligMissingWin = await apiJson<EligibilityApiResponse>(
    `/api/exams/eligibility?roll_no=${encodeURIComponent(stuReal.regNo)}`,
    { skipAuth: true, headers: { 'x-api-key': 'test-counter-key' } },
  );
  assert.equal(eligMissingWin.status, 200);
  assert.ok(eligMissingWin.data.warnings.some((w) => w.includes('Set Apply From to enable payment matching')));

  // Push the 4 exact receipts for 249029700006, 1 old receipt for stuPaidToUnpaid, 1 old receipt for stuAckProt, and duplicate in-window receipt for overpayment test
  const push = await pushReceipts({
    capture: 'resync',
    items: [
      {
        receipt_id: 'OTH-2860',
        receipt_no: 'OTH-2860',
        receipt_date: '2025-09-15',
        academic_year: '2025-26',
        fee_head: 'Exam Fee',
        fee_type: 'Regular',
        amount: 1000,
        payment_mode: 'UPI',
        payment_ref: '025002592967',
        counter: 'C1',
        roll_no: '249029700006',
        student_name: stuReal.fullName,
      },
      {
        receipt_id: 'OTH-4007',
        receipt_no: 'OTH-4007',
        receipt_date: '2026-01-24',
        academic_year: '2025-26',
        fee_head: 'Exam Fee',
        fee_type: 'Regular',
        amount: 1000,
        payment_mode: 'UPI',
        payment_ref: '683034405078',
        counter: 'C1',
        roll_no: '249029700006',
        student_name: stuReal.fullName,
      },
      {
        receipt_id: 'OTH-5003',
        receipt_no: 'OTH-5003',
        receipt_date: '2026-06-18',
        academic_year: '2025-26',
        fee_head: 'Exam Fee',
        fee_type: 'Regular',
        amount: 1000,
        payment_mode: 'UPI',
        payment_ref: '488491650552',
        counter: 'C1',
        roll_no: '249029700006',
        student_name: stuReal.fullName,
      },
      {
        receipt_id: 'OTH-5982',
        receipt_no: 'OTH-5982',
        receipt_date: '2026-10-30',
        academic_year: '2026-27',
        fee_head: 'Exam Fee',
        fee_type: 'Regular',
        amount: 1000,
        payment_mode: 'UPI',
        payment_ref: '956176571391',
        counter: 'C1',
        roll_no: '249029700006',
        student_name: stuReal.fullName,
      },
      // Duplicate in-window receipt for 249029700006 to test Overpaid / Unallocated Surplus
      {
        receipt_id: 'OTH-6050-DUP',
        receipt_no: 'OTH-6050-DUP',
        receipt_date: '2026-10-31',
        academic_year: '2026-27',
        fee_head: 'Exam Fee',
        fee_type: 'Regular',
        amount: 1000,
        payment_mode: 'UPI',
        payment_ref: 'DUP-SURPLUS-99',
        counter: 'C1',
        roll_no: '249029700006',
        student_name: stuReal.fullName,
      },
      // Historical receipt for Paid -> Not Paid transition test
      {
        receipt_id: 'OTH-OLD-8',
        receipt_no: 'OTH-OLD-8',
        receipt_date: '2026-06-15',
        academic_year: '2025-26',
        fee_head: 'Exam Fee',
        fee_type: 'Regular',
        amount: 1000,
        payment_mode: 'UPI',
        payment_ref: 'OLD-8-REF',
        counter: 'C1',
        roll_no: '249029700008',
        student_name: stuPaidToUnpaid.fullName,
      },
      // Historical receipt for Issued Ack protection test
      {
        receipt_id: 'OTH-OLD-7',
        receipt_no: 'OTH-OLD-7',
        receipt_date: '2026-06-15',
        academic_year: '2025-26',
        fee_head: 'Exam Fee',
        fee_type: 'Regular',
        amount: 1000,
        payment_mode: 'UPI',
        payment_ref: 'OLD-7-REF',
        counter: 'C1',
        roll_no: '249029700007',
        student_name: stuAckProt.fullName,
      },
    ],
  });
  assert.equal(push.status, 200);
  assert.equal(push.data.upserted, 7);

  // Verify none auto-matched while applyFrom was empty
  const candBeforeWin = await apiJson<ExamNotificationCandidatesResponse>(
    `/api/exam-notifications/${notif.id}/candidates`,
  );
  assert.equal((candBeforeWin.data.combined || []).find((c) => c.studentId === stuReal.id)!.feePaid, 0);

  // Simulate pre-fix bug state: directly insert legacy/auto allocations for all 4 receipts of 249029700006 (Rs 4,000),
  // plus OTH-OLD-8 for stuPaidToUnpaid, plus OTH-OLD-7 + Issued Acknowledgement for stuAckProt
  const getRegId = (stuId: string) =>
    (
      dbRef
        .prepare(
          `SELECT id FROM exam_registrations WHERE notification_id = ? AND student_id = ? AND kind = 'Regular'`,
        )
        .get(notif.id, stuId) as { id: string }
    ).id;
  const getFeeId = (rcptId: string) =>
    (dbRef.prepare(`SELECT id FROM exam_fees WHERE receipt_id = ?`).get(rcptId) as { id: string }).id;

  const regReal = getRegId(stuReal.id);
  const regUnpaid = getRegId(stuPaidToUnpaid.id);
  const regProt = getRegId(stuAckProt.id);
  const nowIso = new Date().toISOString();

  const insertAutoAlloc = (id: string, feeRcpt: string, regId: string, stuId: string) => {
    dbRef
      .prepare(
        `INSERT INTO exam_fee_allocations (
          id, exam_fee_id, registration_id, notification_id, student_id, kind, semester,
          allocated_amount, match_mode, allocated_by, notes, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'Regular', 5, 1000, 'auto', 'legacy-sync', 'Legacy backfill', 'active', ?, ?)`,
      )
      .run(id, getFeeId(feeRcpt), regId, notif.id, stuId, nowIso, nowIso);
  };

  insertAutoAlloc('leg_alloc_1', 'OTH-2860', regReal, stuReal.id);
  insertAutoAlloc('leg_alloc_2', 'OTH-4007', regReal, stuReal.id);
  insertAutoAlloc('leg_alloc_3', 'OTH-5003', regReal, stuReal.id);
  insertAutoAlloc('leg_alloc_4', 'OTH-5982', regReal, stuReal.id);
  insertAutoAlloc('leg_alloc_8', 'OTH-OLD-8', regUnpaid, stuPaidToUnpaid.id);
  insertAutoAlloc('leg_alloc_7', 'OTH-OLD-7', regProt, stuAckProt.id);

  // Sync registration fee_paid / status to reflect the polluted bug state
  dbRef
    .prepare(`UPDATE exam_registrations SET fee_paid = 4000, status = 'Paid' WHERE id = ?`)
    .run(regReal);
  dbRef
    .prepare(`UPDATE exam_registrations SET fee_paid = 1000, status = 'Paid' WHERE id = ?`)
    .run(regUnpaid);
  dbRef
    .prepare(
      `UPDATE exam_registrations SET fee_paid = 1000, status = 'Acknowledged', acknowledgement_no = 'ACK-PROT-1' WHERE id = ?`,
    )
    .run(regProt);
  dbRef
    .prepare(
      `INSERT INTO exam_acknowledgements (
        id, notification_id, student_id, roll_no, acknowledgement_no, verification_token,
        is_partial, partial_reason, regular_summary_json, supplementary_summary_json,
        optional_summary_json, transaction_ids_json, receipt_nos_json, total_fee_due, total_fee_paid,
        status, issued_by, issued_at
      ) VALUES ('ack_prot_1', ?, ?, ?, 'ACK-PROT-1', 'TOK-PROT', 0, '', '[]', '[]', '[]', '[]', '["OTH-OLD-7"]', 1000, 1000, 'Issued', 'admin', ?)`,
    )
    .run(notif.id, stuAckProt.id, stuAckProt.regNo, nowIso);

  // Confirm passive GET /candidates does NOT silently wipe yet, and shows Out-of-Window warning
  const pollutedCand = await apiJson<ExamNotificationCandidatesResponse>(
    `/api/exam-notifications/${notif.id}/candidates`,
  );
  const pollutedReal = (pollutedCand.data.combined || []).find((c) => c.studentId === stuReal.id)!;
  assert.equal(pollutedReal.feePaid, 4000);
  assert.equal(pollutedReal.hasOutOfWindowMatch, true);

  // Now update ONLY apply_from via DB without running sync yet (to test Reconcile Preview explicitly),
  // as setting applyFrom via PUT also auto-prunes immediately. First let's verify GET /reconcile-preview with applyFrom='2026-10-13'
  dbRef
    .prepare(`UPDATE exam_notifications SET apply_from = '2026-10-13' WHERE id = ?`)
    .run(notif.id);

  const previewRes = await apiJson<{ ok: boolean; preview: ReconcilePreviewResult }>(
    `/api/exam-notifications/${notif.id}/reconcile-preview`,
  );
  assert.equal(previewRes.status, 200);
  const preview = previewRes.data.preview;
  assert.equal(preview.isWindowConfigured, true);
  assert.equal(preview.applyFrom, '2026-10-13');
  assert.equal(preview.windowEndDate, '2026-11-13');
  assert.equal(preview.hasChanges, true);
  // 3 old receipts for 249029700006 + 1 old receipt for 249029700008 = 4 receipts becoming Historical!
  // (OTH-OLD-7 for 249029700007 is blocked from unlinking by Issued Ack)
  assert.equal(preview.receiptsBecomingHistorical, 4);
  assert.equal(preview.studentsPaidToNotPaid, 1);
  assert.equal(preview.issuedAckConflicts.length, 1);
  assert.equal(preview.issuedAckConflicts[0].studentId, stuAckProt.id);

  // Apply Reconcile!
  const applyRes = await apiJson<
    ExamNotificationCandidatesResponse & { ok: boolean; batchId: string }
  >(`/api/exam-notifications/${notif.id}/reconcile-payments`, {
    method: 'POST',
    body: { reason: 'Fix old receipts outside Nov/Dec 2026 Apply From window' },
  });
  assert.equal(applyRes.status, 200);
  const batchId = applyRes.data.batchId;
  assert.ok(batchId.startsWith('recbatch_'));

  // Verify 249029700006 now has ONLY OTH-5982 counted -> Fee Paid 1000, Paid, + Overpaid surplus warning for OTH-6050-DUP!
  const fixedReal = (applyRes.data.combined || []).find((c) => c.studentId === stuReal.id)!;
  assert.equal(fixedReal.feeDue, 1000);
  assert.equal(fixedReal.feePaid, 1000);
  assert.equal(fixedReal.overallStatus, 'Acknowledged');
  assert.equal(fixedReal.unallocatedSurplusAmount, 1000);
  assert.equal(fixedReal.hasOverpaymentWarning, true);
  assert.ok(fixedReal.needsAttentionReasons?.some((r) => r.includes('Unallocated / Overpaid')));
  assert.equal(applyRes.data.summary.overpaidCount, 1);

  // Verify 249029700008 moved from Paid -> Not Paid
  const fixedUnpaid = (applyRes.data.combined || []).find((c) => c.studentId === stuPaidToUnpaid.id)!;
  assert.equal(fixedUnpaid.feePaid, 0);
  assert.equal(fixedUnpaid.overallStatus, 'Not Paid');

  // Verify 249029700007 Issued Acknowledgement remained untouched and flagged as Issued Ack Conflict
  const fixedProt = (applyRes.data.combined || []).find((c) => c.studentId === stuAckProt.id)!;
  assert.equal(fixedProt.feePaid, 1000);
  assert.equal(fixedProt.overallStatus, 'Acknowledged');
  assert.equal(fixedProt.hasAckConflict, true);
  assert.equal(applyRes.data.summary.ackConflictCount, 1);

  // Verify receipt classifications in Fee Counter Receipts Ledger for 249029700006
  const realReceipts = await fetchReceipts(stuReal.regNo);
  const rcptMap = new Map(realReceipts.map((r) => [r.receiptId, r]));
  assert.equal(rcptMap.get('OTH-2860')!.classification, 'Historical');
  assert.equal(rcptMap.get('OTH-2860')!.allocatedAmount, 0);
  assert.equal(rcptMap.get('OTH-4007')!.classification, 'Historical');
  assert.equal(rcptMap.get('OTH-5003')!.classification, 'Historical');
  assert.equal(rcptMap.get('OTH-5982')!.classification, 'Allocated');
  assert.equal(rcptMap.get('OTH-5982')!.allocatedAmount, 1000);
  assert.equal(rcptMap.get('OTH-6050-DUP')!.classification, 'Unallocated');

  // Verify Second Reconcile Run makes 0 changes
  const previewSecond = await apiJson<{ ok: boolean; preview: ReconcilePreviewResult }>(
    `/api/exam-notifications/${notif.id}/reconcile-preview`,
  );
  assert.equal(previewSecond.status, 200);
  assert.equal(previewSecond.data.preview.hasChanges, false);
  assert.equal(previewSecond.data.preview.affectedReceipts.length, 0);

  // Void stuReal's auto-issued ack so subsequent Undo + PUT historical-prune check is not blocked by ack protection
  if (fixedReal.acknowledgement?.id) {
    const voidRealAck = await apiJson(
      `/api/exam-notifications/${notif.id}/acknowledgements/${fixedReal.acknowledgement.id}/void`,
      { method: 'POST', body: { reason: 'Void auto-issued ack before testing undo & re-prune' } },
    );
    assert.equal(voidRealAck.status, 200);
  }

  // Verify Undo Reconcile Batch restores exact previous state
  const undoRes = await apiJson<{ ok: boolean; restoredCount: number }>(
    `/api/exam-fee-allocations/reconcile-batches/${batchId}/undo`,
    { method: 'POST', body: { reason: 'Testing undo restore' } },
  );
  assert.equal(undoRes.status, 200);
  assert.ok(undoRes.data.restoredCount > 0);

  const afterUndoCand = await apiJson<ExamNotificationCandidatesResponse>(
    `/api/exam-notifications/${notif.id}/candidates`,
  );
  assert.equal((afterUndoCand.data.combined || []).find((c) => c.studentId === stuReal.id)!.feePaid, 4000);
  assert.equal(afterUndoCand.data.latestReconcileBatch?.id, batchId);
  assert.ok(Boolean(afterUndoCand.data.latestReconcileBatch?.undoneAt));

  // Re-apply reconcile via PUT /api/exam-notifications/:id (notification edit auto-prunes out-of-window allocations)
  const putRes = await apiJson<{ ok: boolean; notification: ExamNotificationRecord }>(
    `/api/exam-notifications/${notif.id}`,
    {
      method: 'PUT',
      body: {
        reference: 'ANUR/2026/STAGE2-REAL',
        title: 'AKNU 3rd and 5th Semester Dec 2026',
        sessionLabel: 'Nov / Dec 2026',
        semestersByProgramme: { LLB: [3, 5], BALLB: [], BBALLB: [] },
        applyFrom: '2026-10-13',
        startDate: '2026-10-13',
        lastDateNoFine: '2026-11-04',
        lastDateWithFine: '2026-11-13',
      },
    },
  );
  assert.equal(putRes.status, 200);

  const afterPutCand = await apiJson<ExamNotificationCandidatesResponse>(
    `/api/exam-notifications/${notif.id}/candidates`,
  );
  assert.equal((afterPutCand.data.combined || []).find((c) => c.studentId === stuReal.id)!.feePaid, 1000);
  assert.equal(
    (afterPutCand.data.combined || []).find((c) => c.studentId === stuPaidToUnpaid.id)!.overallStatus,
    'Not Paid',
  );

  // Verify GET /api/exam-fee-allocations/targets returns registration options for student
  const targetsRes = await apiJson<{ ok: boolean; targets: FeeAllocationTargetOption[] }>(
    `/api/exam-fee-allocations/targets?studentId=${encodeURIComponent(stuReal.id)}`,
  );
  assert.equal(targetsRes.status, 200);
  assert.ok(targetsRes.data.targets.some((t) => t.registrationId === regReal && t.notificationId === notif.id));
});

