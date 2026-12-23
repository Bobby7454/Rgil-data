import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type {
  BatchSemesterProgressRecord,
  ExamCandidateItem,
  PaperResultRecord,
  StudentRecord,
} from '../src/types/academic.ts';
import {
  buildNotificationPreview,
  detectStudentAndBatchSemesters,
  filterCandidatesByStatus,
  isRegularAttemptResult,
  isStudentLastChance,
} from '../src/utils/examLogic.ts';

const tempDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-stage1-test-'));
process.env.DB_PATH = path.join(tempDbDir, 'rgil-test.sqlite');

after(() => {
  fs.rmSync(tempDbDir, { recursive: true, force: true });
});

function makeStudent(
  overrides: Partial<StudentRecord> & { id: string; regNo: string; fullName: string },
): StudentRecord {
  return {
    admissionNo: '',
    course: 'B.A. LL.B. (5-Year)',
    batch: '2024–29',
    status: 'Provisional',
    cgpa: 7.0,
    percentage: 70,
    studentClass: 'First Class',
    semestersEntered: 4,
    totalSemesters: 10,
    arrearsCount: 0,
    lawcetHallTicket: '',
    lawcetRank: 0,
    admissionCategory: 'Convener',
    scholarship: 'None',
    gender: 'Female',
    dob: '2005-01-01',
    age: 21,
    bloodGroup: 'O+',
    caste: 'OC',
    subCaste: '',
    aadhaarMasked: 'XXXX-XXXX-1234',
    apaarId: '',
    fatherName: 'Parent',
    motherName: 'Mother',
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
  return {
    studentName: 'Test Student',
    course: 'B.A. LL.B. (5-Year)',
    session: 'Mar 2026',
    internalMarks: 16,
    externalMarks: 48,
    totalMarks: 64,
    credits: 6,
    grade: 'C',
    gradePoint: 7,
    status: 'Pass',
    attempts: 1,
    clearedThrough: 'Regular',
    clearedDate: '2026-04-01',
    ...overrides,
  };
}

function makeCandidate(
  overrides: Partial<ExamCandidateItem> & {
    studentId: string;
    registrationStatus: ExamCandidateItem['registrationStatus'];
  },
): ExamCandidateItem {
  return {
    regNo: '249029600001',
    fullName: 'Candidate',
    fatherName: 'Parent',
    course: 'B.A. LL.B. (5-Year)',
    courseKey: 'BALLB',
    notificationProgrammeKey: 'BALLB',
    batch: '2024–29',
    studentStatus: 'Provisional',
    kind: 'Regular',
    regularSemester: 5,
    batchCurrentSemester: 5,
    effectiveSemester: 5,
    semesterOverridden: false,
    semesterOverrideReason: '',
    papers: [],
    selectedPaperCodes: [],
    semesterBreakdown: [],
    missingOptionalGroups: [],
    registrationId: 'reg_1',
    feeDue: 1000,
    feePaid: 0,
    transactionIds: [],
    receiptNos: [],
    acknowledgementNo: '',
    ...overrides,
  };
}

test('Real AKNU PDF parser extracts programmes, semesters, dual fees, last chance, and date hints only', async () => {
  const { parseNotificationPdfBuffer } = await import('../server/examNotificationParser.ts');
  const pdfPath = path.resolve(
    process.cwd(),
    'public/assets/aistudio/Law_III___V_SEM_NOT_-_2026_compressed_3044c023.pdf',
  );
  const buf = fs.readFileSync(pdfPath);
  const parsed = await parseNotificationPdfBuffer(buf, path.basename(pdfPath), 'application/pdf', {
    useLlm: false,
  });

  assert.equal(parsed.usedOcr, false);
  assert.ok(parsed.sha256.length === 64, 'Expected SHA-256 hex digest');
  assert.equal(
    parsed.fields.reference.value,
    'No.ANUR./UG Prof. Courses/Notification/III & V Semester/2026',
  );
  assert.deepEqual(parsed.fields.programmes.value, ['BALLB', 'LLB']);
  assert.ok(!/bba/i.test(parsed.fields.title.value), 'Notification title must strip BBA');
  assert.deepEqual(parsed.fields.semesters.value, [3, 5]);
  assert.ok(parsed.fields.sessionLabel.value.toLowerCase().includes('dec'));

  const uFee = parsed.fields.universityFeeSchedule.value;
  assert.equal(uFee.regularFee, 750);
  assert.equal(uFee.backlogPerPaperFee, 250);
  assert.equal(uFee.backlogMaxFee, 750);
  assert.equal(uFee.registrationFee, 55);
  assert.deepEqual(
    uFee.fineTiers.map((t) => t.amount),
    [1000, 2000, 5000, 10000],
  );
  for (const tier of uFee.fineTiers) {
    assert.equal(tier.chargeToStudent, false, 'University fine tiers must default OFF');
  }

  const rules = parsed.fields.lastChanceRules.value;
  assert.ok(rules.some((r) => r.year === 2022 && r.programme === 'LLB'));
  assert.ok(rules.some((r) => r.year === 2020 && r.programme === 'BALLB'));
  assert.ok(!rules.some((r) => r.programme === 'BBALLB'));

  // CRITICAL: dateHints are populated strictly as hints; never returned as pre-filled saved form fields
  assert.equal(parsed.dateHints.notificationDateHint, '13.10.2026');
  assert.equal(parsed.dateHints.lastDateNoFineHint, '04.11.2026');
  assert.equal(parsed.dateHints.ddDateHint, '05.11.2026');
  assert.equal(parsed.dateHints.specialMessengerHint, '06.11.2026');
  assert.ok(parsed.dateHints.examStartDateHint.includes('14'));
  assert.ok(!('startDate' in parsed.fields), 'Must not emit pre-filled startDate field');
});

test('Auto-semester detection computes regular+1, respects readmissions, excludes discontinued, and flags outliers/last-chance', () => {
  const sNormal = makeStudent({
    id: 's_norm',
    regNo: '249029600001',
    fullName: 'Normal Student',
    batch: '2024–29',
  });
  const sOutlier = makeStudent({
    id: 's_out',
    regNo: '249029600002',
    fullName: 'Outlier Student',
    batch: '2024–29',
  });
  const sNoRes = makeStudent({
    id: 's_none',
    regNo: '249029600003',
    fullName: 'No Result Student',
    batch: '2024–29',
    semestersEntered: 0,
  });
  const sDiscont = makeStudent({
    id: 's_disc',
    regNo: '249029600004',
    fullName: 'Discontinued Student',
    batch: '2024–29',
    status: 'Discontinued',
  });
  const sReadmitted = makeStudent({
    id: 's_readm',
    regNo: '209029600009',
    fullName: 'Readmitted Student',
    batch: '2024–29',
    semestersEntered: 0,
    readmittedSemester: 5,
    status: 'Provisional',
  });
  const sLlbLastChance = makeStudent({
    id: 's_llb_lc',
    regNo: '229028400001',
    fullName: 'LLB 2022 Student',
    course: 'LL.B. (3-Year)',
    batch: '2022–25',
    totalSemesters: 6,
  });

  const results: PaperResultRecord[] = [
    // Normal student has Regular Sem 4 + a Supp clear of Sem 3 (should stay next = Sem 5, not affected by Supp)
    makeResult({
      id: 'r_norm_4',
      studentId: 's_norm',
      regNo: '249029600001',
      semester: 4,
      paperCode: 'BA401',
      subject: 'Pol Sci IV',
      clearedThrough: 'Regular',
    }),
    makeResult({
      id: 'r_norm_supp',
      studentId: 's_norm',
      regNo: '249029600001',
      semester: 3,
      paperCode: 'BA301',
      subject: 'Pol Sci III',
      clearedThrough: 'Supplementary',
    }),
    // Outlier only reached Sem 2 Regular -> next = Sem 3
    makeResult({
      id: 'r_out_2',
      studentId: 's_out',
      regNo: '249029600002',
      semester: 2,
      paperCode: 'BA201',
      subject: 'Economics II',
      clearedThrough: 'Regular',
    }),
    // Discontinued has Sem 8 -> MUST be ignored
    makeResult({
      id: 'r_disc_8',
      studentId: 's_disc',
      regNo: '249029600004',
      semester: 8,
      paperCode: 'BA801',
      subject: 'Company Law',
      clearedThrough: 'Regular',
    }),
    // LLB 2022 student finished Sem 6 -> Completed (0)
    makeResult({
      id: 'r_llb_6',
      studentId: 's_llb_lc',
      regNo: '229028400001',
      course: 'LL.B. (3-Year)',
      semester: 6,
      paperCode: 'LB601',
      subject: 'Arbitration',
      clearedThrough: 'Regular',
    }),
  ];

  // Verify supplementary-only check
  assert.equal(isRegularAttemptResult(results[0]), true);
  assert.equal(isRegularAttemptResult(results[1]), false);

  const detected = detectStudentAndBatchSemesters({
    students: [sNormal, sOutlier, sNoRes, sDiscont, sReadmitted, sLlbLastChance],
    results,
    readmissionHistory: [
      {
        studentId: 's_readm',
        regNo: '209029600009',
        targetSemester: 5,
        continuingBatch: '2024–29',
      },
    ],
    lastChanceRules: [{ year: 2022, programme: 'LLB', note: 'CBCS Last Chance' }],
  });

  // Readmitted student should be at Sem 5
  const readmProfile = detected.studentDetections.get('s_readm')!;
  assert.equal(readmProfile.detectedNextSemester, 5);
  assert.equal(readmProfile.hasAnyResults, false);

  // Batch 2024-29 has majority 5 (sNormal=5, sReadmitted=5), outlier sOutlier=3, noResults sNoRes=1, and excluded sDiscont
  const batch24 = detected.batches.find((b) => b.batch === '2024–29' && b.courseKey === 'BALLB')!;
  assert.ok(batch24);
  assert.equal(batch24.majoritySemester, 5);
  assert.equal(batch24.activeStudentCount, 4);
  assert.ok(batch24.outliers.some((o) => o.studentId === 's_out' && o.detectedSemester === 3));
  assert.ok(batch24.noResultsStudents.some((s) => s.studentId === 's_none'));

  // LLB 2022 batch should be Completed (0) and flagged Last Chance
  const batchLlb22 = detected.batches.find((b) => b.batch === '2022–25' && b.courseKey === 'LLB')!;
  assert.ok(batchLlb22);
  assert.equal(batchLlb22.majoritySemester, 0);
  assert.equal(batchLlb22.isLastChance, true);
  assert.ok(
    isStudentLastChance('2022–25', '229028400001', 'LLB', [
      { year: 2022, programme: 'LLB', note: 'Last chance' },
    ]),
  );
});

test('filterCandidatesByStatus enforces strictly 4 options (Paid excludes Partial, Not Paid excludes Exempt/Withdrawn)', () => {
  const items: ExamCandidateItem[] = [
    makeCandidate({ studentId: 'c_elig', registrationStatus: 'Eligible', feePaid: 0 }),
    makeCandidate({ studentId: 'c_part', registrationStatus: 'Partially Paid', feePaid: 500 }),
    makeCandidate({ studentId: 'c_paid', registrationStatus: 'Paid', feePaid: 1000 }),
    makeCandidate({
      studentId: 'c_ack',
      registrationStatus: 'Acknowledged',
      feePaid: 1000,
      acknowledgementNo: 'ACK-001',
    }),
    makeCandidate({ studentId: 'c_ex', registrationStatus: 'Exempt', feePaid: 0 }),
    makeCandidate({ studentId: 'c_wd', registrationStatus: 'Withdrawn', feePaid: 0 }),
  ];

  assert.equal(filterCandidatesByStatus(items, 'ALL').length, 6);
  assert.deepEqual(
    filterCandidatesByStatus(items, 'PAID').map((c) => c.studentId),
    ['c_paid'],
  );
  assert.deepEqual(
    filterCandidatesByStatus(items, 'NOT_PAID').map((c) => c.studentId),
    ['c_elig', 'c_part'],
  );
  assert.deepEqual(
    filterCandidatesByStatus(items, 'ACKNOWLEDGED').map((c) => c.studentId),
    ['c_ack'],
  );
});

test('Soft delete previews linked counts, enforces typed confirmation + reason, voids acks, unlinks payments without deleting receipts, and enforces 30-day restore window', async () => {
  const { db } = await import('../server/db.ts');
  const {
    computeNotificationDeletePreview,
    getAllExamNotifications,
    getExamNotificationById,
    restoreExamNotification,
    softDeleteExamNotification,
  } = await import('../server/examNotifications.ts');

  const now = new Date().toISOString();
  const notifId = 'notif_delete_test';
  const regAckId = 'reg_ack_1';
  const feeId = 'efee_1';
  const regPayId = 'erp_1';

  db.prepare(
    `INSERT INTO exam_notifications (
      id, reference_no, title, session_label, academic_year, term, exam_session,
      semesters_by_programme_json, extra_supplementary_json,
      arrear_semesters_by_programme_json, include_all_arrear_semesters,
      max_arrear_years, max_arrear_attempts,
      start_date, last_date_no_fine, last_date_with_fine, exam_start_date,
      status, file_path, source_file_name, source_mime_type, source_file_size,
      created_by, created_at, updated_at
    ) VALUES (?, 'REF-1', 'Test Law Notification', 'Dec 2026', '', '', 'Dec 2026', '{"LLB":[3]}', '{}', '{}', 0, 0, 0, '', '', '', '', 'open', '', '', '', 0, 'admin', ?, ?)`,
  ).run(notifId, now, now);

  db.prepare(
    `INSERT INTO exam_registrations (
      id, notification_id, student_id, roll_no, kind, semester,
      papers_snapshot_json, fee_due, fee_paid, status,
      acknowledgement_no, issued_at, issued_by, created_at, updated_at
    ) VALUES (?, ?, 'stu_1', '249028400001', 'Regular', 3, '[]', 1000, 1000, 'Acknowledged', 'ACK-2026-001', ?, 'admin', ?, ?)`,
  ).run(regAckId, notifId, now, now, now);

  db.prepare(
    `INSERT INTO exam_acknowledgements (
      id, notification_id, student_id, roll_no, acknowledgement_no, verification_token,
      is_partial, total_fee_due, total_fee_paid, status, issued_by, issued_at
    ) VALUES ('ack_del_1', ?, 'stu_1', '249028400001', 'ACK-2026-001', 'TOK-DEL-1', 0, 1000, 1000, 'Issued', 'admin', ?)`,
  ).run(notifId, now);

  db.prepare(
    `INSERT INTO exam_fees (
      id, receipt_id, receipt_no, receipt_date, academic_year,
      fee_head, fee_type, amount, payment_mode, payment_ref,
      counter, roll_no, student_name, father_name, course, batch,
      fee_student_id, matched_student_id, matched, source,
      synced_at, created_at, updated_at
    ) VALUES (?, 'rcpt_1', 'R-100', '2026-10-15', '2026-27', 'Exam Fee', 'Regular', 1000, 'UPI', 'TXN-123', 'C1', '249028400001', 'Student One', 'Father', 'LL.B. (3-Year)', '2024–27', 'fs_1', 'stu_1', 1, 'fee-counter', ?, ?, ?)`,
  ).run(feeId, now, now, now);

  db.prepare(
    `INSERT INTO exam_fee_allocations (
      id, exam_fee_id, registration_id, notification_id, student_id, kind, semester,
      allocated_amount, match_mode, allocated_by, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'stu_1', 'Regular', 3, 1000, 'auto', 'admin', 'active', ?, ?)`,
  ).run(regPayId, feeId, regAckId, notifId, now, now);

  const preview = computeNotificationDeletePreview(notifId);
  assert.ok(preview);
  assert.equal(preview.registrationsCount, 1);
  assert.equal(preview.matchedPaymentsCount, 1);
  assert.equal(preview.issuedAcknowledgementsCount, 1);
  assert.equal(preview.requiresTypedConfirmation, true);
  assert.equal(preview.requiresReason, true);

  const actor = { id: 'usr_admin', username: 'admin', role: 'super_admin' };

  // Missing typed confirmation -> throws
  assert.throws(() =>
    softDeleteExamNotification({ id: notifId, actor, confirmText: 'wrong', reason: 'test' }),
  );

  // Missing reason -> throws
  assert.throws(() =>
    softDeleteExamNotification({ id: notifId, actor, confirmText: 'DELETE', reason: '' }),
  );

  // Valid soft delete
  const delRes = softDeleteExamNotification({
    id: notifId,
    actor,
    confirmText: 'DELETE',
    reason: 'Revised notification issued',
  });
  assert.equal(delRes.voidedAcknowledgements, 1);
  assert.equal(delRes.unlinkedPayments, 1);

  assert.equal(getExamNotificationById(notifId, false), null);
  assert.equal(
    getAllExamNotifications('deleted').some((n) => n.id === notifId),
    true,
  );

  // Payment allocation unlinked, but exam_fees receipt preserved!
  const remainingLinks = db
    .prepare("SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE registration_id = ? AND status = 'active'")
    .get(regAckId) as unknown as { cnt: number };
  assert.equal(Number(remainingLinks.cnt), 0);

  const receiptStillExists = db
    .prepare('SELECT id FROM exam_fees WHERE id = ?')
    .get(feeId) as unknown as { id?: string } | undefined;
  assert.equal(receiptStillExists?.id, feeId);

  // Acknowledgement voided & fee_paid reset
  const regRow = db
    .prepare('SELECT status, fee_paid, voided_at, void_reason FROM exam_registrations WHERE id = ?')
    .get(regAckId) as unknown as {
      status: string;
      fee_paid: number;
      voided_at: string;
      void_reason: string;
    };
  assert.equal(regRow.status, 'Eligible');
  assert.equal(regRow.fee_paid, 0);
  assert.ok(regRow.voided_at.length > 0);
  assert.equal(regRow.void_reason, 'Revised notification issued');

  // Restore fails after 30 days
  const thirtyOneDaysLater = Date.now() + 31 * 24 * 60 * 60 * 1000;
  assert.throws(
    () => restoreExamNotification({ id: notifId, actor, nowMs: thirtyOneDaysLater }),
    /30 days/,
  );

  // Restore succeeds within 30 days
  const fiveDaysLater = Date.now() + 5 * 24 * 60 * 60 * 1000;
  const restored = restoreExamNotification({ id: notifId, actor, nowMs: fiveDaysLater });
  assert.equal(restored.deletedAt, null);
  assert.ok(getExamNotificationById(notifId, false));

  // Audit logs exist
  const auditActions = (
    db.prepare('SELECT action FROM audit_logs WHERE target = ?').all(notifId) as unknown as Array<{
      action: string;
    }>
  ).map((r) => r.action);
  assert.ok(auditActions.includes('EXAM_NOTIFICATION_SOFT_DELETED'));
  assert.ok(auditActions.includes('EXAM_NOTIFICATION_RESTORED'));
});

test('buildNotificationPreview reflects configured batchProgress semester and unlocks Sem 3 Regular candidates when Sem 2 results are pending', () => {
  const s2025 = makeStudent({
    id: 's_2025_1',
    regNo: '259029600001',
    fullName: 'Junior Sem 3 Student',
    course: 'B.A. LL.B. (5-Year)',
    batch: '2025–30',
    semestersEntered: 1,
  });
  const s2024 = makeStudent({
    id: 's_2024_1',
    regNo: '249029600001',
    fullName: 'Senior Sem 5 Student',
    course: 'B.A. LL.B. (5-Year)',
    batch: '2024–29',
    semestersEntered: 4,
  });

  const results: PaperResultRecord[] = [
    makeResult({
      id: 'r_2025_s1',
      studentId: 's_2025_1',
      regNo: '259029600001',
      semester: 1,
      paperCode: 'BA101',
      subject: 'English I',
      clearedThrough: 'Regular',
    }),
    makeResult({
      id: 'r_2024_s4',
      studentId: 's_2024_1',
      regNo: '249029600001',
      semester: 4,
      paperCode: 'BA401',
      subject: 'Pol Sci IV',
      clearedThrough: 'Regular',
    }),
  ];

  const baseProgress: BatchSemesterProgressRecord[] = [
    {
      id: 'bsp_ballb_2025_30',
      programme: 'B.A. LL.B. (5-Year)',
      courseKey: 'BALLB',
      batch: '2025–30',
      currentSemester: 2,
      additionalSemesters: [],
      highestResultSemester: 1,
      studentCount: 1,
      confirmed: false,
      updatedBy: 'system',
      updatedAt: '2026-10-01T00:00:00.000Z',
      history: [],
    },
    {
      id: 'bsp_ballb_2024_29',
      programme: 'B.A. LL.B. (5-Year)',
      courseKey: 'BALLB',
      batch: '2024–29',
      currentSemester: 5,
      additionalSemesters: [],
      highestResultSemester: 4,
      studentCount: 1,
      confirmed: true,
      updatedBy: 'system',
      updatedAt: '2026-10-01T00:00:00.000Z',
      history: [],
    },
  ];

  const previewAuto = buildNotificationPreview({
    semestersByProgramme: { LLB: [], BALLB: [3, 5], BBALLB: [] },
    extraSupplementaryByProgramme: { LLB: [], BALLB: [], BBALLB: [] },
    lastChanceRules: [],
    students: [s2025, s2024],
    results,
    catalog: [],
    batchProgress: baseProgress,
    optionalChoices: [],
    semesterOverrides: [],
    arrearAdjustments: [],
  });

  // With batch 2025-30 still at Sem 2 (only Sem 1 results entered), Sem 3 has 0 regular candidates and Sem 5 has 1
  const sem3Before = previewAuto.targets.find((t) => t.courseKey === 'BALLB' && t.semester === 3);
  const sem5Before = previewAuto.targets.find((t) => t.courseKey === 'BALLB' && t.semester === 5);
  assert.equal(sem3Before?.regularCount, 0);
  assert.equal(sem5Before?.regularCount, 1);
  assert.equal(
    previewAuto.detectedBatches?.find((b) => b.batch === '2025–30')?.configuredSemester,
    2,
  );

  // Once staff confirm 2025-30 at Sem 3, Sem 3 Regular candidates populate immediately
  const updatedProgress = baseProgress.map((bp) =>
    bp.batch === '2025–30' ? { ...bp, currentSemester: 3, confirmed: true } : bp,
  );
  const previewConfirmed = buildNotificationPreview({
    semestersByProgramme: { LLB: [], BALLB: [3, 5], BBALLB: [] },
    extraSupplementaryByProgramme: { LLB: [], BALLB: [], BBALLB: [] },
    lastChanceRules: [],
    students: [s2025, s2024],
    results,
    catalog: [],
    batchProgress: updatedProgress,
    optionalChoices: [],
    semesterOverrides: [],
    arrearAdjustments: [],
  });

  const sem3After = previewConfirmed.targets.find((t) => t.courseKey === 'BALLB' && t.semester === 3);
  const sem5After = previewConfirmed.targets.find((t) => t.courseKey === 'BALLB' && t.semester === 5);
  assert.equal(sem3After?.regularCount, 1);
  assert.equal(sem5After?.regularCount, 1);
  assert.equal(
    previewConfirmed.detectedBatches?.find((b) => b.batch === '2025–30')?.configuredSemester,
    3,
  );
});

test('recomputeBatchSemesterProgress does not downgrade a confirmed batch semester when prior results are pending', async () => {
  const { db } = await import('../server/db.ts');
  const { recomputeBatchSemesterProgress } = await import('../server/examNotifications.ts');

  const now = new Date().toISOString();
  const s2025 = makeStudent({
    id: 'stu_recompute_2025',
    regNo: '259029700001',
    fullName: 'LLB 2025 Batch Student',
    course: 'LL.B. (3-Year)',
    batch: '2025–28',
    semestersEntered: 1,
    totalSemesters: 6,
  });
  const r2025 = makeResult({
    id: 'res_recompute_2025_s1',
    studentId: s2025.id,
    regNo: s2025.regNo,
    course: 'LL.B. (3-Year)',
    semester: 1,
    paperCode: 'LB101',
    subject: 'Contracts I',
    clearedThrough: 'Regular',
  });

  db.prepare(
    `INSERT OR REPLACE INTO students (id, reg_no, course, batch, status, deleted, data_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  ).run(s2025.id, s2025.regNo, s2025.course, s2025.batch, s2025.status, JSON.stringify(s2025), now, now);

  db.prepare(
    `INSERT OR REPLACE INTO results (id, student_id, reg_no, semester, paper_code, status, data_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    r2025.id,
    r2025.studentId,
    r2025.regNo,
    r2025.semester,
    r2025.paperCode,
    r2025.status,
    JSON.stringify(r2025),
    now,
    now,
  );

  // Confirm LLB 2025-28 manually at Sem 4 (edit action) while stored results only reach Sem 1
  db.prepare(
    `INSERT OR REPLACE INTO batch_semester_progress (
      id, programme, course_key, batch, current_semester,
      additional_semesters_json, highest_result_semester, confirmed,
      history_json, updated_by, updated_at
    ) VALUES (?, ?, ?, ?, 4, '[]', 1, 1, ?, 'admin', ?)`,
  ).run(
    'bsp_llb_2025_28',
    'LL.B. (3-Year)',
    'LLB',
    '2025–28',
    JSON.stringify([{ previousSemester: 2, nextSemester: 4, action: 'edit', reason: 'Manual test', updatedBy: 'admin', updatedAt: now }]),
    now,
  );

  const refreshedManual = recomputeBatchSemesterProgress('admin', new Date(2026, 11, 15));
  const llb25Manual = refreshedManual.find((b) => b.courseKey === 'LLB' && b.batch === '2025–28');
  assert.ok(llb25Manual);
  assert.equal(llb25Manual.currentSemester, 4, 'Confirmed manual Sem 4 must not be downgraded to Sem 3');
  assert.equal(llb25Manual.confirmed, true);

  // When a batch row was only auto-seeded & auto-confirmed at Sem 2 (no manual edit), Dec 2026 calendar upgrades it to Sem 3
  db.prepare(
    `INSERT OR REPLACE INTO batch_semester_progress (
      id, programme, course_key, batch, current_semester,
      additional_semesters_json, highest_result_semester, confirmed,
      history_json, updated_by, updated_at
    ) VALUES (?, ?, ?, ?, 2, '[]', 1, 1, ?, 'admin', ?)`,
  ).run(
    'bsp_llb_2025_28',
    'LL.B. (3-Year)',
    'LLB',
    '2025–28',
    JSON.stringify([
      { previousSemester: 2, nextSemester: 2, action: 'confirm', reason: 'Confirmed on creation', updatedBy: 'admin', updatedAt: now },
      { previousSemester: 0, nextSemester: 2, action: 'seed', reason: 'Auto-detected', updatedBy: 'system', updatedAt: now },
    ]),
    now,
  );

  const refreshedAuto = recomputeBatchSemesterProgress('admin', new Date(2026, 11, 15));
  const llb25Auto = refreshedAuto.find((b) => b.courseKey === 'LLB' && b.batch === '2025–28');
  assert.ok(llb25Auto);
  assert.equal(llb25Auto.currentSemester, 3, 'Auto-confirmed Sem 2 batch must advance to Sem 3 in Dec 2026 even when Sem 2 results are pending');
});

test('detectStudentAndBatchSemesters advances 2025 batches to Sem 3 in Dec 2026 when Sem 2 results are unreleased without flagging cohort as outliers', () => {
  const s2025A = makeStudent({
    id: 's25_a',
    regNo: '259029600001',
    fullName: 'Student A',
    course: 'B.A. LL.B. (5-Year)',
    batch: '2025–30',
    semestersEntered: 1,
  });
  const s2025B = makeStudent({
    id: 's25_b',
    regNo: '259029600002',
    fullName: 'Student B',
    course: 'B.A. LL.B. (5-Year)',
    batch: '2025–30',
    semestersEntered: 1,
  });
  const results = [
    makeResult({
      id: 'r25_a1',
      studentId: 's25_a',
      regNo: '259029600001',
      semester: 1,
      paperCode: 'BA101',
      subject: 'English I',
      clearedThrough: 'Regular',
    }),
    makeResult({
      id: 'r25_b1',
      studentId: 's25_b',
      regNo: '259029600002',
      semester: 1,
      paperCode: 'BA101',
      subject: 'English I',
      clearedThrough: 'Regular',
    }),
  ];

  const detected = detectStudentAndBatchSemesters({
    students: [s2025A, s2025B],
    results,
    referenceDate: new Date(2026, 11, 15),
  });
  const b25 = detected.batches.find((b) => b.batch === '2025–30');
  assert.ok(b25);
  assert.equal(b25.majoritySemester, 3);
  assert.equal(b25.outliers.length, 0);
});


