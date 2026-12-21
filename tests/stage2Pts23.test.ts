import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import express, { type Request, type Response, type NextFunction } from 'express';
import type {
  ExamNotificationRecord,
  PaperCatalogRecord,
  PaperResultRecord,
  StudentRecord,
} from '../src/types/academic.ts';
import {
  findMissingNotificationOptionalTargets,
  getPrefilledOptionalPapers,
  getRequiredOptionalTargetsForNotification,
  resolveSupplementaryOptionalPaper,
  SUBJECT_CATALOG_SEED,
} from '../src/utils/examLogic.ts';

const tempDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-stage2-pts23-'));
process.env.DB_PATH = path.join(tempDbDir, 'rgil-test.sqlite');

let baseUrl = '';
let server: http.Server | null = null;
let dbRef: typeof import('../server/db.ts').db;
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

function makeCatalog(): PaperCatalogRecord[] {
  const now = '2026-01-01T00:00:00.000Z';
  return SUBJECT_CATALOG_SEED.map((s) => ({
    id: `cat_${s.paperCode.toLowerCase()}`,
    ...s,
    createdAt: now,
    updatedAt: now,
  }));
}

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

function insertFeeReceipt(params: {
  id: string;
  receiptId: string;
  receiptNo: string;
  feeHead: 'Exam Fee' | 'UG Exam Fee' | 'UG Supply Fee';
  feeType: 'Regular' | 'Supplementary';
  amount: number;
  rollNo: string;
  studentId: string;
  paymentRef: string;
  receiptDate?: string;
}): void {
  const now = new Date().toISOString();
  dbRef
    .prepare(
      `INSERT INTO exam_fees (
        id, receipt_id, receipt_no, receipt_date, academic_year,
        fee_head, fee_type, amount, payment_mode, payment_ref, counter,
        roll_no, student_name, father_name, course, batch,
        fee_student_id, matched_student_id, matched, source, synced_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, '2026-27', ?, ?, ?, 'UPI', ?, 'C1', ?, 'Test Student', 'Parent', 'LL.B. (3-Year)', '2024–27', 'fs_1', ?, 1, 'fee-counter', ?, ?, ?)`,
    )
    .run(
      params.id,
      params.receiptId,
      params.receiptNo,
      params.receiptDate || '2026-10-18',
      params.feeHead,
      params.feeType,
      params.amount,
      params.paymentRef,
      params.rollNo,
      params.studentId,
      now,
      now,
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

before(async () => {
  const dbMod = await import('../server/db.ts');
  dbRef = dbMod.db;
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
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  fs.rmSync(tempDbDir, { recursive: true, force: true });
});

test('Scenario 1 & 2: Dual candidate cross-references and per-semester Supplementary pricing (including Seminar flat fee)', async () => {
  // Batch 2024-27 LLB in Semester 5 (Regular), with backlogs in Sem 3 (2 theory + 1 seminar = 3 papers? Wait: Seminar flat 1000 vs tier)
  insertBatchSemester({
    id: 'bp_llb_2024',
    programme: 'LL.B. (3-Year)',
    courseKey: 'LLB',
    batch: '2024–27',
    currentSemester: 5,
  });

  // Batch 2023-26 LLB in Semester 6 (so Sem 5 supplementary optional fallback can also be tested cleanly)
  insertBatchSemester({
    id: 'bp_llb_2023',
    programme: 'LL.B. (3-Year)',
    courseKey: 'LLB',
    batch: '2023–26',
    currentSemester: 6,
  });

  const dualStudent = makeStudent({
    id: 'stu_dual_1',
    regNo: '249028400010',
    fullName: 'Asha Dual Candidate',
    course: 'LL.B. (3-Year)',
    batch: '2024–27',
  });
  insertStudent(dualStudent);

  // Regular progress results through Sem 4 (passes in S1,S2,S4) + arrears in S1 (1 theory) and S3 (Seminar only)
  insertResult(
    makeResult({
      id: 'res_dual_s1_01',
      studentId: dualStudent.id,
      regNo: dualStudent.regNo,
      semester: 1,
      paperCode: 'LLB-S1-01',
      subject: 'Law of Contracts-I',
      status: 'Fail',
      externalMarks: 12,
      totalMarks: 27,
    }),
  );
  insertResult(
    makeResult({
      id: 'res_dual_s3_sem',
      studentId: dualStudent.id,
      regNo: dualStudent.regNo,
      semester: 3,
      paperCode: 'LLB-S3-SEM',
      subject: 'Seminar & Clinical Legal Education',
      status: 'Fail',
      internalMarks: 0,
      externalMarks: 25,
      totalMarks: 25,
    }),
  );

  // Create OPEN notification covering LLB Sem 1, 3, 5 with required optional paper LLB:5 -> LLB-S5-05A
  const createRes = await apiJson<{ ok: boolean; notification: ExamNotificationRecord; error?: string }>(
    '/api/exam-notifications',
    {
      method: 'POST',
      body: {
        reference: 'ANUR/2026/DUAL-1',
        title: 'LL.B. Nov/Dec 2026 Regular & Backlog',
        sessionLabel: 'Dec 2026',
        semestersByProgramme: { LLB: [1, 3, 5], BALLB: [], BBALLB: [] },
        optionalPapersByTarget: { 'LLB:5': 'LLB-S5-05A' },
        confirmOptionalPapers: true,
        status: 'open',
        applyFrom: '2026-10-01',
        lastDateNoFine: '2026-10-25',
        lastDateWithFine: '2026-10-31',
        feeSchedule: {
          regularFeePerSemester: 1000,
          supplementaryTier1Fee: 500,
          supplementaryTier2Fee: 750,
          supplementaryTier3PlusFee: 1000,
          supplementarySeminarFlatFee: 1000,
        },
      },
    },
  );
  assert.equal(createRes.status, 201, createRes.data.error);
  const notif = createRes.data.notification;

  const payload = examNotifsMod.buildNotificationCandidatesPayload(notif);

  // Appears in BOTH regular & arrears tabs with cross-reference summaries
  const regItem = payload.regular.find((c) => c.studentId === dualStudent.id);
  const arrItem = payload.arrears.find((c) => c.studentId === dualStudent.id);
  const combItem = (payload.combined || []).find((c) => c.studentId === dualStudent.id);

  assert.ok(regItem, 'Dual student must appear in regular candidates list');
  assert.ok(arrItem, 'Dual student must appear in arrears candidates list');
  assert.ok(combItem, 'Dual student must appear in combined candidates list');

  assert.ok(regItem.alsoSupplementarySummary?.includes('Sem 1'));
  assert.ok(regItem.alsoSupplementarySummary?.includes('Sem 3'));
  assert.ok(arrItem.alsoRegularSummary?.includes('Sem 5'));

  // Two separate Supplementary registration rows (Sem 1: 1 theory => ₹500, Sem 3: Seminar => flat ₹1000)
  const suppRows = dbRef
    .prepare(
      `SELECT semester, fee_due, kind FROM exam_registrations
       WHERE notification_id = ? AND student_id = ? AND kind = 'Supplementary'
       ORDER BY semester ASC`,
    )
    .all(notif.id, dualStudent.id) as unknown as Array<{
    semester: number;
    fee_due: number;
    kind: string;
  }>;
  assert.equal(suppRows.length, 2);
  assert.deepEqual(
    suppRows.map((r) => ({ semester: r.semester, fee_due: r.fee_due })),
    [
      { semester: 1, fee_due: 500 },
      { semester: 3, fee_due: 1000 },
    ],
  );

  // Combined rollup: Regular ₹1,000 + Supp Sem 1 ₹500 + Supp Sem 3 ₹1,000 = ₹2,500
  assert.equal(combItem.regularComponent?.feeDue, 1000);
  assert.equal(combItem.supplementaryComponents.length, 2);
  assert.equal(combItem.feeDue, 2500);
  assert.equal(combItem.feePaid, 0);
  assert.equal(combItem.overallStatus, 'Not Paid');
  assert.equal(combItem.pendingBadge, 'Both pending');

  // Verify unticking Sem 1 paper requires mandatory reason & recalculates fees live
  const noReasonUntick = await apiJson<{ ok: boolean; error?: string }>(
    `/api/exam-notifications/${notif.id}/supplementary-selection`,
    {
      method: 'PUT',
      body: {
        studentId: dualStudent.id,
        selectedPaperCodes: ['LLB-S3-SEM'],
        untickedReasons: {},
      },
    },
  );
  assert.equal(noReasonUntick.status, 400);

  const validUntick = await apiJson<{
    ok: boolean;
    combined: Array<{ studentId: string; feeDue: number; supplementaryComponents: Array<{ semester: number; feeDue: number; selectedPaperCount: number }> }>;
  }>(`/api/exam-notifications/${notif.id}/supplementary-selection`, {
    method: 'PUT',
    body: {
      studentId: dualStudent.id,
      selectedPaperCodes: ['LLB-S3-SEM'],
      untickedReasons: { 'LLB-S1-01': 'Student deferred Sem 1 arrear to next session' },
    },
  });
  assert.equal(validUntick.status, 200);
  const updatedComb = validUntick.data.combined.find((c) => c.studentId === dualStudent.id)!;
  assert.equal(updatedComb.feeDue, 2000); // Reg 1000 + Sem 3 1000

  // Re-tick Sem 1 paper so subsequent payment matching scenario has both active
  await apiJson(`/api/exam-notifications/${notif.id}/supplementary-selection`, {
    method: 'PUT',
    body: {
      studentId: dualStudent.id,
      selectedPaperCodes: ['LLB-S1-01', 'LLB-S3-SEM'],
      reason: 'Re-selected all arrear papers',
    },
  });
});

test('Scenario 3: Strict fee-head payment matching, eligibility API, combined & partial acknowledgements, and void/reissue', async () => {
  const notif = examNotifsMod.getAllExamNotifications('active').find((n) => n.reference === 'ANUR/2026/DUAL-1')!;
  assert.ok(notif);

  // Pay ONLY Regular receipt (Exam Fee ₹1000) for stu_dual_1 -> must NOT cover Supplementary!
  insertFeeReceipt({
    id: 'ef_dual_reg',
    receiptId: 'RCPT-DUAL-REG-1',
    receiptNo: 'R-2001',
    feeHead: 'Exam Fee',
    feeType: 'Regular',
    amount: 1000,
    rollNo: '249028400010',
    studentId: 'stu_dual_1',
    paymentRef: 'TXN-REG-2001',
  });

  const rec1 = await apiJson<{ ok: boolean; combined: Array<{ studentId: string; feeDue: number; feePaid: number; overallStatus: string; pendingBadge: string | null; needsAttention: boolean; regularComponent?: { registrationStatus: string; feePaid: number }; supplementaryComponents: Array<{ semester: number; registrationStatus: string; feePaid: number }> }> }>(
    `/api/exam-notifications/${notif.id}/reconcile-payments`,
    { method: 'POST', body: {} },
  );
  assert.equal(rec1.status, 200);
  const c1 = rec1.data.combined.find((c) => c.studentId === 'stu_dual_1')!;
  assert.equal(c1.regularComponent?.registrationStatus, 'Paid');
  assert.equal(c1.regularComponent?.feePaid, 1000);
  assert.equal(c1.supplementaryComponents[0].feePaid, 0);
  assert.equal(c1.supplementaryComponents[1].feePaid, 0);
  assert.equal(c1.feePaid, 1000);
  assert.equal(c1.overallStatus, 'Not Paid');
  assert.equal(c1.pendingBadge, 'Supplementary pending');
  assert.equal(c1.needsAttention, true);

  // Check Eligibility API with X-API-Key
  const eligUnauth = await apiJson('/api/exams/eligibility?roll_no=249028400010', { skipAuth: true });
  assert.equal(eligUnauth.status, 401);

  const eligRes = await apiJson<import('../src/types/academic.ts').EligibilityApiResponse>(
    '/api/exams/eligibility?roll_no=249028400010',
    {
      skipAuth: true,
      headers: { 'x-api-key': 'test-counter-key' },
    },
  );
  assert.equal(eligRes.status, 200);
  assert.equal(eligRes.data.regular.eligible, true);
  assert.equal(eligRes.data.regular.semesters[0]?.status, 'Paid');
  assert.equal(eligRes.data.supplementary.eligible, true);
  assert.equal(eligRes.data.supplementary.semesters.length, 2);
  assert.equal(eligRes.data.combined.expectedFee, 2500);
  assert.equal(eligRes.data.combined.paidFee, 1000);
  assert.equal(eligRes.data.combined.balance, 1500);
  assert.equal(eligRes.data.combined.pendingBadge, 'Supplementary pending');
  assert.ok(eligRes.data.warnings.some((w) => w.includes('Supplementary fee')));

  // Normal acknowledgement must be BLOCKED while Supplementary is pending
  const blockedAck = await apiJson<{ ok: boolean; error?: string }>(
    `/api/exam-notifications/${notif.id}/acknowledgements/issue`,
    {
      method: 'POST',
      body: { studentId: 'stu_dual_1' },
    },
  );
  assert.equal(blockedAck.status, 400);

  // Partial acknowledgement requires mandatory reason
  const partialNoReason = await apiJson<{ ok: boolean; error?: string }>(
    `/api/exam-notifications/${notif.id}/acknowledgements/issue`,
    {
      method: 'POST',
      body: { studentId: 'stu_dual_1', partial: true, reason: '' },
    },
  );
  assert.equal(partialNoReason.status, 400);

  // Pay partial UG Supply Fee of ₹500 -> should allocate strictly to Sem 1 (ascending) first!
  insertFeeReceipt({
    id: 'ef_dual_supp1',
    receiptId: 'RCPT-DUAL-SUPP-1',
    receiptNo: 'R-2002',
    feeHead: 'UG Supply Fee',
    feeType: 'Supplementary',
    amount: 500,
    rollNo: '249028400010',
    studentId: 'stu_dual_1',
    paymentRef: 'TXN-SUPP-2002',
    receiptDate: '2026-10-19',
  });

  // Issue Partial Acknowledgement with reason -> succeeds and later Void it when full payment arrives
  const partialAckRes = await apiJson<{
    ok: boolean;
    acknowledgement: { id: string; isPartial: boolean; acknowledgementNo: string; optionalSummary: Array<{ paperCode: string }> };
  }>(`/api/exam-notifications/${notif.id}/acknowledgements/issue`, {
    method: 'POST',
    body: {
      studentId: 'stu_dual_1',
      partial: true,
      reason: 'Student paid Regular + Sem 1 arrear, will pay Sem 3 seminar tomorrow',
    },
  });
  assert.equal(partialAckRes.status, 201);
  assert.equal(partialAckRes.data.acknowledgement.isPartial, true);
  assert.ok(
    partialAckRes.data.acknowledgement.optionalSummary.some((o) => o.paperCode === 'LLB-S5-05A'),
  );

  // Pay remaining ₹1000 UG Supply Fee for Sem 3
  insertFeeReceipt({
    id: 'ef_dual_supp2',
    receiptId: 'RCPT-DUAL-SUPP-2',
    receiptNo: 'R-2003',
    feeHead: 'UG Supply Fee',
    feeType: 'Supplementary',
    amount: 1000,
    rollNo: '249028400010',
    studentId: 'stu_dual_1',
    paymentRef: 'TXN-SUPP-2003',
    receiptDate: '2026-10-20',
  });

  await apiJson(`/api/exam-notifications/${notif.id}/reconcile-payments`, { method: 'POST', body: {} });

  // Void partial acknowledgement without reason -> 400
  const voidNoReason = await apiJson(
    `/api/exam-notifications/${notif.id}/acknowledgements/${partialAckRes.data.acknowledgement.id}/void`,
    { method: 'POST', body: { reason: '', reissue: true } },
  );
  assert.equal(voidNoReason.status, 400);

  // Void old partial ack and Reissue full combined acknowledgement
  const voidAndReissueRes = await apiJson<{
    ok: boolean;
    voided: { id: string; status: string };
    reissued: { id: string; status: string; isPartial: boolean; totalFeePaid: number; totalFeeDue: number; transactionIds: string[] };
  }>(
    `/api/exam-notifications/${notif.id}/acknowledgements/${partialAckRes.data.acknowledgement.id}/void`,
    {
      method: 'POST',
      body: { reason: 'Full payment completed; upgrading from partial ack', reissue: true },
    },
  );
  assert.equal(voidAndReissueRes.status, 200);
  assert.equal(voidAndReissueRes.data.voided.status, 'Voided');
  assert.equal(voidAndReissueRes.data.reissued.totalFeeDue, 2500);
  assert.equal(voidAndReissueRes.data.reissued.totalFeePaid, 2500);
  assert.ok(voidAndReissueRes.data.reissued.transactionIds.includes('TXN-REG-2001'));
  assert.ok(voidAndReissueRes.data.reissued.transactionIds.includes('TXN-SUPP-2002'));
  assert.ok(voidAndReissueRes.data.reissued.transactionIds.includes('TXN-SUPP-2003'));

  // Test reverse pendingBadge: 'Regular pending' on a second dual student
  const revStu = makeStudent({
    id: 'stu_dual_rev',
    regNo: '249028400011',
    fullName: 'Bala Reverse Pending',
    course: 'LL.B. (3-Year)',
    batch: '2024–27',
  });
  insertStudent(revStu);
  insertResult(
    makeResult({
      id: 'res_rev_s1_01',
      studentId: revStu.id,
      regNo: revStu.regNo,
      semester: 1,
      paperCode: 'LLB-S1-02',
      subject: 'Law of Contracts-II',
      status: 'Fail',
      externalMarks: 10,
      totalMarks: 25,
    }),
  );
  insertFeeReceipt({
    id: 'ef_rev_supp',
    receiptId: 'RCPT-REV-SUPP-1',
    receiptNo: 'R-2004',
    feeHead: 'UG Supply Fee',
    feeType: 'Supplementary',
    amount: 500,
    rollNo: revStu.regNo,
    studentId: revStu.id,
    paymentRef: 'TXN-REV-SUPP',
  });
  const revRec = await apiJson<{
    ok: boolean;
    combined: Array<{ studentId: string; pendingBadge: string | null; overallStatus: string }>;
  }>(`/api/exam-notifications/${notif.id}/reconcile-payments`, { method: 'POST', body: {} });
  const revCand = revRec.data.combined.find((c) => c.studentId === revStu.id)!;
  assert.equal(revCand.overallStatus, 'Not Paid');
  assert.equal(revCand.pendingBadge, 'Regular pending');
});

test('Scenario 4: Semester optional selection, per-student exception preservation, Supplementary fallback & Please verify, and 409 Void & Reissue on optional change', async () => {
  const notif = examNotifsMod.getAllExamNotifications('active').find((n) => n.reference === 'ANUR/2026/DUAL-1')!;
  assert.ok(notif);

  // Set per-student optional exception on stu_dual_rev for LLB Sem 5 (must NOT be overwritten by session optional LLB-S5-05A)
  const excNoReason = await apiJson(`/api/students/stu_dual_rev/optional-choice`, {
    method: 'PUT',
    body: { semester: 5, paperCode: 'LLB-S5-05B', isException: true, reason: '' },
  });
  assert.equal(excNoReason.status, 400);

  const excOk = await apiJson(`/api/students/stu_dual_rev/optional-choice`, {
    method: 'PUT',
    body: {
      semester: 5,
      paperCode: 'LLB-S5-05B',
      isException: true,
      reason: 'Transferred student studying International Human Rights',
    },
  });
  assert.equal(excOk.status, 200);

  // Add a Sem 6 (2023-26) student with a failed Sem 5 optional paper under two cases:
  // 4a) Failed with explicit paperCode LLB-S5-05B in results -> stays LLB-S5-05B (even though session is 05A) and needsVerification = false
  const stuHistOpt = makeStudent({
    id: 'stu_opt_hist',
    regNo: '239028400021',
    fullName: 'Deepa Result Optional',
    course: 'LL.B. (3-Year)',
    batch: '2023–26',
  });
  insertStudent(stuHistOpt);
  insertResult(
    makeResult({
      id: 'res_hist_s5_opt',
      studentId: stuHistOpt.id,
      regNo: stuHistOpt.regNo,
      semester: 5,
      paperCode: 'LLB-S5-05B',
      subject: 'International Human Rights',
      status: 'Fail',
      externalMarks: 15,
      totalMarks: 30,
    }),
  );

  // 4b) Unit check for resolveSupplementaryOptionalPaper fallback when no prior history exists -> marks needsVerification = true
  const catalog = makeCatalog();
  const s5Options = catalog.filter((p) => p.courseKey === 'LLB' && p.semester === 5 && p.paperType === 'optional');
  const fallbackRes = resolveSupplementaryOptionalPaper({
    courseKey: 'LLB',
    notifProgKey: 'LLB',
    studentResults: [],
    earlierRegistrationPapers: [],
    studentChoices: [],
    semester: 5,
    optionalGroup: 'LLB-S5-OPT',
    options: s5Options,
    notificationOptionalPapers: { 'LLB:5': 'LLB-S5-05A' },
  });
  assert.equal(fallbackRes.paper?.paperCode, 'LLB-S5-05A');
  assert.equal(fallbackRes.source, 'notification_fallback');
  assert.equal(fallbackRes.needsVerification, true);

  // Sync and check candidate lists & student_optional_choices table
  examNotifsMod.syncRegistrationsAndMatchPayments(notif.id, 'admin');
  const afterSync = examNotifsMod.buildNotificationCandidatesPayload(notif, { skipAutoSync: true });

  const dualReg = afterSync.regular.find((c) => c.studentId === 'stu_dual_1')!;
  const revReg = afterSync.regular.find((c) => c.studentId === 'stu_dual_rev')!;
  const histArr = afterSync.arrears.find((c) => c.studentId === stuHistOpt.id)!;

  assert.equal(dualReg.papers.find((p) => p.paperType === 'optional')?.paperCode, 'LLB-S5-05A');
  assert.equal(revReg.papers.find((p) => p.paperType === 'optional')?.paperCode, 'LLB-S5-05B');
  assert.equal(revReg.papers.find((p) => p.paperType === 'optional')?.optionalResolutionSource, 'student_exception');

  const suppOptPaper = histArr.papers.find((p) => p.semester === 5 && p.paperType === 'optional');
  assert.equal(suppOptPaper?.paperCode, 'LLB-S5-05B');
  assert.equal(suppOptPaper?.needsVerification, false);

  // Verify student_optional_choices has session row for stu_dual_1 and preserved exception for stu_dual_rev
  const optRows = dbRef
    .prepare(
      `SELECT student_id, paper_code, is_exception, source FROM student_optional_choices
       WHERE student_id IN ('stu_dual_1', 'stu_dual_rev') AND semester = 5`,
    )
    .all() as unknown as Array<{
    student_id: string;
    paper_code: string;
    is_exception: number;
    source: string;
  }>;
  const rowDual = optRows.find((r) => r.student_id === 'stu_dual_1');
  const rowRev = optRows.find((r) => r.student_id === 'stu_dual_rev');
  assert.equal(rowDual?.paper_code, 'LLB-S5-05A');
  assert.equal(rowDual?.is_exception, 0);
  assert.equal(rowRev?.paper_code, 'LLB-S5-05B');
  assert.equal(rowRev?.is_exception, 1);

  // Changing notification optional paper after stu_dual_1 has an active Issued acknowledgement -> 409 requiresVoidAndReissue
  const conflictRes = await apiJson<{
    ok: boolean;
    requiresVoidAndReissue?: boolean;
    affectedCount?: number;
  }>(`/api/exam-notifications/${notif.id}/optional-papers`, {
    method: 'PUT',
    body: {
      optionalPapersByTarget: { 'LLB:5': 'LLB-S5-05B' },
      confirmOptionalPapers: true,
    },
  });
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.data.requiresVoidAndReissue, true);
  assert.equal(conflictRes.data.affectedCount, 1);

  // Confirm Void & Reissue -> succeeds, reissues acknowledgement with LLB-S5-05B
  const confirmChangeRes = await apiJson<{
    ok: boolean;
    voidedCount: number;
    reissuedCount: number;
    notification: ExamNotificationRecord;
  }>(`/api/exam-notifications/${notif.id}/optional-papers`, {
    method: 'PUT',
    body: {
      optionalPapersByTarget: { 'LLB:5': 'LLB-S5-05B' },
      confirmOptionalPapers: true,
      confirmVoidAcknowledgements: true,
      reissueAfterVoid: true,
      reason: 'University circular switched Sem 5 optional to International Human Rights',
    },
  });
  assert.equal(confirmChangeRes.status, 200);
  assert.equal(confirmChangeRes.data.voidedCount, 1);
  assert.equal(confirmChangeRes.data.reissuedCount, 1);
  assert.equal(confirmChangeRes.data.notification.optionalPapersByTarget?.['LLB:5'], 'LLB-S5-05B');
});

test('Scenario 5: Opening notification blocks when required optional paper is missing, and prefill reads prior notification', async () => {
  const catalog = makeCatalog();

  // Required optional target detection for B.A. LL.B. Sem 9 + LL.B. Sem 6
  const targets = getRequiredOptionalTargetsForNotification(
    { BALLB: [9], LLB: [6], BBALLB: [] },
    {},
    catalog,
  );
  assert.equal(targets.length, 2);
  const missing = findMissingNotificationOptionalTargets(
    { BALLB: [9], LLB: [6], BBALLB: [] },
    { 'LLB:6': 'LLB-S6-05A' },
    catalog,
  );
  assert.equal(missing.length, 1);
  assert.equal(missing[0].targetKey, 'BALLB:9');

  // Opening notification without setting required LLB:5 optional paper fails with 400
  const openBlocked = await apiJson<{ ok: boolean; error?: string }>('/api/exam-notifications', {
    method: 'POST',
    body: {
      reference: 'ANUR/2026/MISSING-OPT',
      title: 'Notification Missing Optional',
      sessionLabel: 'Dec 2026',
      semestersByProgramme: { LLB: [5], BALLB: [], BBALLB: [] },
      optionalPapersByTarget: {},
      status: 'open',
    },
  });
  assert.equal(openBlocked.status, 400);
  assert.ok(openBlocked.data.error?.includes('Sem 5'));

  // Prefill reads from prior notification created in Scenario 1
  const allNotifs = examNotifsMod.getAllExamNotifications('active');
  const prefill = getPrefilledOptionalPapers(allNotifs);
  assert.equal(prefill.optionalPapersByTarget['LLB:5'], 'LLB-S5-05B');
  assert.ok(prefill.prefillSourceByTarget['LLB:5']?.title.includes('LL.B. Nov/Dec 2026'));
});
