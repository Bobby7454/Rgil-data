import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type {
  CandidatePaymentExplanationPayload,
  ExamNotificationCandidatesResponse,
  PaymentCleanupReport,
  StudentRecord,
} from '../src/types/academic.ts';

function makeStu(id: string, regNo: string, fullName: string): StudentRecord {
  return {
    id,
    regNo,
    admissionNo: '',
    fullName,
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
    email: 'stu@example.com',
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
  };
}

test('Stage 1 startup cleanup migration: pre-cleanup backup, idempotent cleanup_v1, 249029700006/259029700032/259029700005, Issued Ack protection, why-this-status, banner dismiss & CSV export', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-stage1-cleanup-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    // 1. Create an existing "dirty" database simulating pre-Stage-1 production state
    const raw = new DatabaseSync(dbFile);
    raw.exec(`
      CREATE TABLE students (
        id TEXT PRIMARY KEY, reg_no TEXT NOT NULL, course TEXT NOT NULL DEFAULT '',
        batch TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'Active',
        deleted INTEGER NOT NULL DEFAULT 0, data_json TEXT NOT NULL, owner_id TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE results (
        id TEXT PRIMARY KEY, student_id TEXT NOT NULL, reg_no TEXT NOT NULL,
        semester INTEGER NOT NULL, paper_code TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'Pass',
        data_json TEXT NOT NULL, owner_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE batch_semester_progress (
        id TEXT PRIMARY KEY, programme TEXT NOT NULL, course_key TEXT NOT NULL,
        batch TEXT NOT NULL, current_semester INTEGER NOT NULL,
        additional_semesters_json TEXT NOT NULL DEFAULT '[]', highest_result_semester INTEGER NOT NULL DEFAULT 0,
        confirmed INTEGER NOT NULL DEFAULT 1, history_json TEXT NOT NULL DEFAULT '[]',
        updated_by TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
        UNIQUE(course_key, batch)
      );
      CREATE TABLE exam_notifications (
        id TEXT PRIMARY KEY, reference_no TEXT NOT NULL DEFAULT '', title TEXT NOT NULL,
        session_label TEXT NOT NULL DEFAULT '', academic_year TEXT NOT NULL DEFAULT '',
        term TEXT NOT NULL DEFAULT '', exam_session TEXT NOT NULL DEFAULT '',
        semesters_by_programme_json TEXT NOT NULL DEFAULT '{}', extra_supplementary_json TEXT NOT NULL DEFAULT '{}',
        arrear_semesters_by_programme_json TEXT NOT NULL DEFAULT '{}', include_all_arrear_semesters INTEGER NOT NULL DEFAULT 0,
        max_arrear_years INTEGER NOT NULL DEFAULT 0, max_arrear_attempts INTEGER NOT NULL DEFAULT 0,
        apply_from TEXT NOT NULL DEFAULT '', start_date TEXT NOT NULL DEFAULT '',
        last_date_no_fine TEXT NOT NULL DEFAULT '', last_date_with_fine TEXT NOT NULL DEFAULT '',
        exam_start_date TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open',
        file_path TEXT NOT NULL DEFAULT '', source_file_name TEXT NOT NULL DEFAULT '',
        source_mime_type TEXT NOT NULL DEFAULT '', source_file_size INTEGER NOT NULL DEFAULT 0,
        optional_papers_json TEXT NOT NULL DEFAULT '{}',
        created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        deleted_at TEXT, deleted_by TEXT NOT NULL DEFAULT '', delete_reason TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE exam_notification_fee_schedules (
        id TEXT PRIMARY KEY, notification_id TEXT NOT NULL UNIQUE,
        regular_fee_per_semester REAL NOT NULL DEFAULT 1000,
        supplementary_tier_1_fee REAL NOT NULL DEFAULT 500,
        supplementary_tier_2_fee REAL NOT NULL DEFAULT 750,
        supplementary_tier_3_plus_fee REAL NOT NULL DEFAULT 1000,
        supplementary_seminar_flat_fee REAL NOT NULL DEFAULT 1000,
        improvement_fee REAL, other_fees_json TEXT NOT NULL DEFAULT '[]',
        late_fee_tiers_json TEXT NOT NULL DEFAULT '[]',
        updated_by TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
      );
      CREATE TABLE exam_registrations (
        id TEXT PRIMARY KEY, notification_id TEXT NOT NULL, student_id TEXT NOT NULL,
        roll_no TEXT NOT NULL, kind TEXT NOT NULL, semester INTEGER NOT NULL,
        papers_snapshot_json TEXT NOT NULL DEFAULT '[]', fee_due REAL NOT NULL DEFAULT 0,
        fee_paid REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'Eligible',
        acknowledgement_no TEXT NOT NULL DEFAULT '', issued_at TEXT NOT NULL DEFAULT '',
        issued_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(notification_id, student_id, kind, semester)
      );
      CREATE TABLE exam_fees (
        id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL UNIQUE, receipt_no TEXT NOT NULL DEFAULT '',
        receipt_date TEXT NOT NULL DEFAULT '', academic_year TEXT NOT NULL DEFAULT '',
        fee_head TEXT NOT NULL, fee_type TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0,
        payment_mode TEXT NOT NULL DEFAULT '', payment_ref TEXT NOT NULL DEFAULT '',
        counter TEXT NOT NULL DEFAULT '', roll_no TEXT NOT NULL DEFAULT '',
        student_name TEXT NOT NULL DEFAULT '', father_name TEXT NOT NULL DEFAULT '',
        course TEXT NOT NULL DEFAULT '', batch TEXT NOT NULL DEFAULT '',
        fee_student_id TEXT NOT NULL DEFAULT '', matched_student_id TEXT NOT NULL DEFAULT '',
        matched INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'fee-counter',
        capture_mode TEXT NOT NULL DEFAULT 'live', received_at TEXT NOT NULL DEFAULT '',
        classification TEXT NOT NULL DEFAULT 'Unallocated', timing_classification TEXT NOT NULL DEFAULT 'Live',
        historical_override INTEGER NOT NULL DEFAULT 0, synced_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE exam_fee_allocations (
        id TEXT PRIMARY KEY, exam_fee_id TEXT NOT NULL, registration_id TEXT NOT NULL,
        notification_id TEXT NOT NULL, student_id TEXT NOT NULL, kind TEXT NOT NULL,
        semester INTEGER NOT NULL, allocated_amount REAL NOT NULL DEFAULT 0,
        match_mode TEXT NOT NULL DEFAULT 'auto', allocated_by TEXT NOT NULL DEFAULT 'system',
        notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active',
        unlink_reason TEXT NOT NULL DEFAULT '', unlinked_by TEXT NOT NULL DEFAULT '',
        unlinked_at TEXT NOT NULL DEFAULT '', cleanup_batch_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE exam_acknowledgements (
        id TEXT PRIMARY KEY, notification_id TEXT NOT NULL, student_id TEXT NOT NULL,
        roll_no TEXT NOT NULL DEFAULT '', acknowledgement_no TEXT NOT NULL UNIQUE,
        verification_token TEXT NOT NULL DEFAULT '', is_partial INTEGER NOT NULL DEFAULT 0,
        partial_reason TEXT NOT NULL DEFAULT '', regular_summary_json TEXT NOT NULL DEFAULT '[]',
        supplementary_summary_json TEXT NOT NULL DEFAULT '[]', optional_summary_json TEXT NOT NULL DEFAULT '[]',
        transaction_ids_json TEXT NOT NULL DEFAULT '[]', receipt_nos_json TEXT NOT NULL DEFAULT '[]',
        total_fee_due REAL NOT NULL DEFAULT 0, total_fee_paid REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'Issued', issued_by TEXT NOT NULL DEFAULT '', issued_at TEXT NOT NULL
      );
    `);

    const now = '2026-11-01T10:00:00.000Z';
    raw.prepare(
      `INSERT INTO batch_semester_progress (id, programme, course_key, batch, current_semester, confirmed, updated_by, updated_at)
       VALUES ('bp_1', 'LL.B. (3-Year)', 'LLB', '2024–27', 5, 1, 'admin', ?)`,
    ).run(now);

    const students = [
      makeStu('stu_0006', '249029700006', 'Real Student 0006'),
      makeStu('stu_0032', '259029700032', 'Student 0032'),
      makeStu('stu_0005', '259029700005', 'Student 0005'),
      makeStu('stu_prot', '249029700007', 'Protected Ack Student'),
      makeStu('stu_hist', '249029700008', 'Historical Only Student'),
    ];
    for (const s of students) {
      raw.prepare(
        `INSERT INTO students (id, reg_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, 'usr_admin', ?, ?)`,
      ).run(s.id, s.regNo, s.course, s.batch, s.status, JSON.stringify(s), now, now);
    }

    raw.prepare(
      `INSERT INTO exam_notifications (
        id, reference_no, title, session_label, semesters_by_programme_json, optional_papers_json,
        apply_from, start_date, last_date_no_fine, last_date_with_fine, status, created_by, created_at, updated_at
      ) VALUES ('notif_1', 'ANUR/2026/01', 'AKNU 3rd & 5th Sem', 'Nov / Dec 2026', '{"LLB":[3,5]}', '{"LLB:5":"LLB-S5-05A"}',
        '2026-10-13', '2026-10-13', '2026-11-04', '2026-11-13', 'open', 'admin', ?, ?)`,
    ).run(now, now);

    raw.prepare(
      `INSERT INTO exam_notification_fee_schedules (
        id, notification_id, regular_fee_per_semester, updated_by, updated_at
      ) VALUES ('sched_1', 'notif_1', 1000, 'admin', ?)`,
    ).run(now);

    const insReg = raw.prepare(
      `INSERT INTO exam_registrations (id, notification_id, student_id, roll_no, kind, semester, papers_snapshot_json, fee_due, fee_paid, status, acknowledgement_no, created_at, updated_at)
       VALUES (?, 'notif_1', ?, ?, 'Regular', 5, '[]', 1000, ?, ?, ?, ?, ?)`,
    );
    insReg.run('reg_0006', 'stu_0006', '249029700006', 4000, 'Paid', '', now, now);
    insReg.run('reg_0032', 'stu_0032', '259029700032', 1000, 'Paid', '', now, now);
    insReg.run('reg_0005', 'stu_0005', '259029700005', 1000, 'Paid', '', now, now);
    insReg.run('reg_prot', 'stu_prot', '249029700007', 1000, 'Acknowledged', 'ACK-STAGE1-PROT', now, now);
    insReg.run('reg_hist', 'stu_hist', '249029700008', 1000, 'Paid', '', now, now);

    const insFee = raw.prepare(
      `INSERT INTO exam_fees (id, receipt_id, receipt_no, receipt_date, fee_head, fee_type, amount, payment_mode, payment_ref, roll_no, student_name, matched_student_id, matched, synced_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Exam Fee', 'Regular', 1000, 'UPI', ?, ?, ?, ?, 1, ?, ?, ?)`,
    );
    // 249029700006: 3 historical + 1 valid (OTH-5982)
    insFee.run('fee_1', 'OTH-2860', 'OTH-2860', '2025-09-15', '025002592967', '249029700006', 'Real Student 0006', 'stu_0006', now, now, now);
    insFee.run('fee_2', 'OTH-4007', 'OTH-4007', '2026-01-24', '683034405078', '249029700006', 'Real Student 0006', 'stu_0006', now, now, now);
    insFee.run('fee_3', 'OTH-5003', 'OTH-5003', '2026-06-18', '488491650552', '249029700006', 'Real Student 0006', 'stu_0006', now, now, now);
    insFee.run('fee_4', 'OTH-5982', 'OTH-5982', '2026-10-30', '956176571391', '249029700006', 'Real Student 0006', 'stu_0006', now, now, now);
    // 259029700032: OTH-6028 (historical 2026-06-10)
    insFee.run('fee_5', 'OTH-6028', 'OTH-6028', '2026-06-10', 'REF-6028', '259029700032', 'Student 0032', 'stu_0032', now, now, now);
    // 259029700005: OTH-6022 (in window 2026-10-28)
    insFee.run('fee_6', 'OTH-6022', 'OTH-6022', '2026-10-28', 'REF-6022', '259029700005', 'Student 0005', 'stu_0005', now, now, now);
    // Protected ack old receipt
    insFee.run('fee_7', 'OTH-OLD-PROT', 'OTH-OLD-PROT', '2026-06-15', 'REF-PROT', '249029700007', 'Protected Ack Student', 'stu_prot', now, now, now);
    // Historical only old receipt
    insFee.run('fee_8', 'OTH-OLD-HIST', 'OTH-OLD-HIST', '2026-06-15', 'REF-HIST', '249029700008', 'Historical Only Student', 'stu_hist', now, now, now);

    const insAlloc = raw.prepare(
      `INSERT INTO exam_fee_allocations (id, exam_fee_id, registration_id, notification_id, student_id, kind, semester, allocated_amount, match_mode, allocated_by, status, created_at, updated_at)
       VALUES (?, ?, ?, 'notif_1', ?, 'Regular', 5, 1000, 'auto', 'system', 'active', ?, ?)`,
    );
    insAlloc.run('al_1', 'fee_1', 'reg_0006', 'stu_0006', now, now);
    insAlloc.run('al_2', 'fee_2', 'reg_0006', 'stu_0006', now, now);
    insAlloc.run('al_3', 'fee_3', 'reg_0006', 'stu_0006', now, now);
    insAlloc.run('al_4', 'fee_4', 'reg_0006', 'stu_0006', now, now);
    insAlloc.run('al_5', 'fee_5', 'reg_0032', 'stu_0032', now, now);
    insAlloc.run('al_6', 'fee_6', 'reg_0005', 'stu_0005', now, now);
    insAlloc.run('al_7', 'fee_7', 'reg_prot', 'stu_prot', now, now);
    insAlloc.run('al_8', 'fee_8', 'reg_hist', 'stu_hist', now, now);

    raw.prepare(
      `INSERT INTO exam_acknowledgements (
        id, notification_id, student_id, roll_no, acknowledgement_no, verification_token,
        is_partial, total_fee_due, total_fee_paid, status, issued_by, issued_at
      ) VALUES ('ack_prot', 'notif_1', 'stu_prot', '249029700007', 'ACK-STAGE1-PROT', 'TOK-1', 0, 1000, 1000, 'Issued', 'admin', ?)`,
    ).run(now);
    raw.close();

    // 2. Run a subprocess importing db + examNotifications to boot cleanly and run startup migration
    const probeCode = `
      import express from 'express';
      import { db } from './server/db.ts';
      import { registerExamNotificationRoutes, runOneTimePaymentCleanupMigration, getLatestPaymentCleanupReport } from './server/examNotifications.ts';
      const app = express();
      app.use(express.json());
      const auth = (req, _res, next) => {
        req.authUser = { id: 'usr_a', username: 'admin', role: 'super_admin', permissions: { canView: true, canEdit: true, canAdd: true, canDelete: true } };
        next();
      };
      const perm = () => (_req, _res, next) => next();
      registerExamNotificationRoutes({
        app, requireAuth: auth, requirePermission: perm, extractClientIp: () => '127.0.0.1',
        verifyExamFeeApiKey: () => ({ ok: true })
      });
      // Simulate second startup / idempotency check
      const secondRun = runOneTimePaymentCleanupMigration();
      const reportCount = db.prepare('SELECT COUNT(*) AS cnt FROM payment_cleanup_reports').get();
      const srv = app.listen(0, '127.0.0.1', async () => {
        const port = srv.address().port;
        const base = 'http://127.0.0.1:' + port;
        const cand = await (await fetch(base + '/api/exam-notifications/notif_1/candidates')).json();
        const why = await (await fetch(base + '/api/exam-notifications/notif_1/candidates/stu_0006/why')).json();
        const repBefore = await (await fetch(base + '/api/exam-notifications/cleanup-report')).json();
        const dismiss = await (await fetch(base + '/api/exam-notifications/cleanup-report/dismiss', { method: 'POST', headers: {'Content-Type':'application/json'}, body: '{}' })).json();
        const csvRes = await fetch(base + '/api/exam-notifications/cleanup-report/export.csv');
        const csvText = await csvRes.text();
        console.log(JSON.stringify({ secondRun, reportCount, cand, why, repBefore, dismiss, csvText }));
        srv.close();
      });
    `;
    const out = execFileSync(
      process.execPath,
      [...process.execArgv, '--input-type=module', '-e', probeCode],
      {
        cwd: process.cwd(),
        env: { ...process.env, DB_PATH: dbFile },
        encoding: 'utf8',
      },
    );

    const parsed = JSON.parse(out.trim()) as {
      secondRun: PaymentCleanupReport;
      reportCount: { cnt: number };
      cand: ExamNotificationCandidatesResponse;
      why: { ok: boolean; explanation: CandidatePaymentExplanationPayload };
      repBefore: { ok: boolean; report: PaymentCleanupReport };
      dismiss: { ok: boolean; report: PaymentCleanupReport };
      csvText: string;
    };

    // Assert pre-cleanup backup was created inside workDir/backups/
    const backupFiles = fs.readdirSync(path.join(workDir, 'backups'));
    assert.ok(backupFiles.some((f) => f.startsWith('rgil-pre-payment-cleanup-') && f.endsWith('.sqlite')));

    // Idempotent: 1 cleanup_v1 row only
    assert.equal(parsed.reportCount.cnt, 1);
    assert.equal(parsed.repBefore.report.id, 'cleanup_v1');
    assert.equal(parsed.repBefore.report.hasImpact, true);
    assert.equal(parsed.repBefore.report.receiptsHistoricalCount, 5); // 3 for 0006 + 1 for 0032 + 1 for 0008
    assert.equal(parsed.repBefore.report.studentsChangedCount, 2); // 0032 and 0008 went Paid -> Not Paid
    assert.equal(parsed.repBefore.report.issuedAckConflicts.length, 1);
    assert.equal(parsed.repBefore.report.issuedAckConflicts[0].rollNo, '249029700007');
    assert.equal(parsed.repBefore.report.issuedAckConflicts[0].acknowledgementNo, 'ACK-STAGE1-PROT');

    // Banner dismissed persisted in DB
    assert.equal(parsed.repBefore.report.bannerDismissedAt, '');
    assert.ok(Boolean(parsed.dismiss.report.bannerDismissedAt));

    // CSV contains affected students
    assert.ok(parsed.csvText.includes('249029700006'));
    assert.ok(parsed.csvText.includes('259029700032'));

    // Verify real students state
    const c0006 = parsed.cand.combined!.find((c) => c.studentId === 'stu_0006')!;
    assert.equal(c0006.feeDue, 1000);
    assert.equal(c0006.feePaid, 1000);
    assert.equal(c0006.overallStatus, 'Paid');
    assert.deepEqual(c0006.receiptNos, ['OTH-5982']);
    assert.deepEqual(c0006.transactionIds, ['956176571391']);

    const c0032 = parsed.cand.combined!.find((c) => c.studentId === 'stu_0032')!;
    assert.equal(c0032.feePaid, 0);
    assert.equal(c0032.overallStatus, 'Not Paid');

    const c0005 = parsed.cand.combined!.find((c) => c.studentId === 'stu_0005')!;
    assert.equal(c0005.feePaid, 1000);
    assert.equal(c0005.overallStatus, 'Paid');

    const cProt = parsed.cand.combined!.find((c) => c.studentId === 'stu_prot')!;
    assert.equal(cProt.overallStatus, 'Acknowledged');
    assert.equal(cProt.hasAckConflict, true);

    // Why this status? endpoint breakdown for 249029700006
    const whyExp = parsed.why.explanation;
    assert.equal(whyExp.totalDue, 1000);
    assert.equal(whyExp.totalAllocated, 1000);
    assert.equal(whyExp.receipts.length, 4);
    const counted = whyExp.receipts.filter((r) => r.decision === 'counted');
    const notCounted = whyExp.receipts.filter((r) => r.decision === 'not_counted');
    assert.equal(counted.length, 1);
    assert.equal(counted[0].receiptNo, 'OTH-5982');
    assert.equal(notCounted.length, 3);
    assert.ok(notCounted.every((r) => r.reason.toLowerCase().includes('before apply from')));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Stage 1 code hygiene: no runtime references to retired exam_registration_payments outside db.ts, and index.html disables HTTP cache', () => {
  const notifsSrc = fs.readFileSync(path.join(process.cwd(), 'server/examNotifications.ts'), 'utf8');
  const feesSrc = fs.readFileSync(path.join(process.cwd(), 'server/examFees.ts'), 'utf8');
  assert.equal(
    notifsSrc.includes('exam_registration_payments'),
    false,
    'server/examNotifications.ts must not query or write legacy exam_registration_payments',
  );
  assert.equal(
    feesSrc.includes('exam_registration_payments'),
    false,
    'server/examFees.ts must not query or write legacy exam_registration_payments',
  );

  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.ok(serverSrc.includes('no-store, no-cache, must-revalidate'));
});
