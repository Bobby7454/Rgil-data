import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type {
  CandidatePaymentExplanationPayload,
  ExamAcknowledgementRecord,
  ExamFeeDeletePreview,
  ExamFeeDeleteResult,
  ExamFeeRecord,
  ExamFeeRestoreResult,
  ExamFeesSummaryResponse,
  ExamNotificationCandidatesResponse,
  StudentRecord,
} from '../src/types/academic.ts';

function makeStudent(id: string, regNo: string, fullName: string): StudentRecord {
  return {
    id,
    regNo,
    admissionNo: '',
    fullName,
    course: 'LL.B. (3-Year)',
    batch: '2024–27',
    status: 'Provisional',
    cgpa: 7.2,
    percentage: 72,
    studentClass: 'First Class',
    semestersEntered: 4,
    totalSemesters: 6,
    arrearsCount: 0,
    lawcetHallTicket: '',
    lawcetRank: 0,
    admissionCategory: 'Convener',
    scholarship: 'None',
    gender: 'Male',
    dob: '2002-05-15',
    age: 24,
    bloodGroup: 'B+',
    caste: 'OC',
    subCaste: '',
    aadhaarMasked: 'XXXX-XXXX-5678',
    apaarId: '',
    fatherName: 'Father Name',
    motherName: 'Mother Name',
    parentMobile: '9876543210',
    occupation: '',
    doorStreet: '',
    areaMandal: '',
    district: 'Kakinada',
    state: 'Andhra Pradesh',
    pinCode: '533001',
    mobile: '9876543210',
    email: `${regNo}@example.com`,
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

function isoOffsetDays(daysFromToday: number): string {
  const dt = new Date();
  dt.setUTCDate(dt.getUTCDate() + daysFromToday);
  return dt.toISOString().slice(0, 10);
}

test('Stage 2: out-of-window insert, 249029700066 past/today/duplicate, soft-delete + tombstones + restore, /verify, reissue & hide-draft', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-stage2-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');
  const todayIso = isoOffsetDays(0);
  const windowStartIso = isoOffsetDays(-10);
  const windowEndNoFineIso = isoOffsetDays(5);
  const windowEndWithFineIso = isoOffsetDays(14);
  const outOfWindowPastIso = isoOffsetDays(-45);
  const olderPastIso = isoOffsetDays(-120);

  try {
    // Seed a pre-Stage-2 schema (without deleted_at / tombstones / ack hidden columns) to also verify Stage 2 backup + idempotent migration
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
      CREATE TABLE exam_fees (
        id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL, receipt_no TEXT NOT NULL DEFAULT '',
        receipt_date TEXT NOT NULL DEFAULT '', academic_year TEXT NOT NULL DEFAULT '',
        fee_head TEXT NOT NULL, fee_type TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0,
        payment_mode TEXT NOT NULL DEFAULT '', payment_ref TEXT NOT NULL DEFAULT '',
        counter TEXT NOT NULL DEFAULT '', roll_no TEXT NOT NULL DEFAULT '',
        student_name TEXT NOT NULL DEFAULT '', father_name TEXT NOT NULL DEFAULT '',
        course TEXT NOT NULL DEFAULT '', batch TEXT NOT NULL DEFAULT '',
        fee_student_id TEXT NOT NULL DEFAULT '', matched_student_id TEXT NOT NULL DEFAULT '',
        matched INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'fee-counter',
        capture TEXT NOT NULL DEFAULT 'live', received_at TEXT NOT NULL DEFAULT '',
        classification TEXT NOT NULL DEFAULT 'Unallocated', timing_classification TEXT NOT NULL DEFAULT 'Live',
        historical_override INTEGER NOT NULL DEFAULT 0, synced_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
        UNIQUE(receipt_id, fee_head)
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

    const now = new Date().toISOString();
    raw.prepare(
      `INSERT INTO batch_semester_progress (id, programme, course_key, batch, current_semester, confirmed, updated_by, updated_at)
       VALUES ('bp_1', 'LL.B. (3-Year)', 'LLB', '2024–27', 5, 1, 'admin', ?)`,
    ).run(now);

    const students = [
      makeStudent('stu_0066', '249029700066', 'Student Zero Zero Six Six'),
      makeStudent('stu_0010', '249029700010', 'Student Zero Zero One Zero'),
      makeStudent('stu_0011', '249029700011', 'Student Zero Zero One One'),
      makeStudent('stu_0012', '249029700012', 'Student Zero Zero One Two'),
    ];
    for (const s of students) {
      raw.prepare(
        `INSERT INTO students (id, reg_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, 'usr_admin', ?, ?)`,
      ).run(s.id, s.regNo, s.course, s.batch, s.status, JSON.stringify(s), now, now);
    }
    raw.close();

    const probeCode = `
      import express from 'express';
      import { db } from './server/db.ts';
      import { registerExamFeeRoutes } from './server/examFees.ts';
      import { registerExamNotificationRoutes } from './server/examNotifications.ts';

      const app = express();
      app.use(express.json());
      const requireAuth = (req, res, next) => {
        if (req.headers['x-test-unauth'] === '1') {
          res.status(401).json({ ok: false, error: 'Unauthorized' });
          return;
        }
        req.authUser = {
          id: 'usr_admin',
          username: 'exam_admin',
          role: 'super_admin',
          permissions: { canView: true, canEdit: true, canAdd: true, canDelete: true },
        };
        next();
      };
      const requirePermission = () => (_req, _res, next) => next();

      registerExamNotificationRoutes({
        app,
        requireAuth,
        requirePermission,
        extractClientIp: () => '127.0.0.1',
        verifyExamFeeApiKey: () => ({ ok: true }),
      });
      registerExamFeeRoutes({
        app,
        requireAuth,
        requirePermission,
        extractClientIp: () => '127.0.0.1',
        verifyExamFeeApiKey: () => ({ ok: true }),
      });

      const srv = app.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const j = async (url, opts) => {
          const r = await fetch(base + url, opts);
          return { status: r.status, body: await r.json() };
        };
        const t = async (url, opts) => {
          const r = await fetch(base + url, opts);
          return { status: r.status, text: await r.text() };
        };

        try {
          // Create an open notification covering LLB Sem 5 whose payment window includes today
          const createNotif = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'ANUR/2026/S2',
              title: 'AKNU 5th Sem Regular & Supply',
              sessionLabel: 'Nov / Dec 2026',
              semestersByProgramme: { LLB: [5], BALLB: [], BBALLB: [] },
              optionalPapersByTarget: { 'LLB:5': 'LLB-S5-05A' },
              confirmOptionalPapers: true,
              status: 'open',
              applyFrom: ${JSON.stringify(windowStartIso)},
              startDate: ${JSON.stringify(windowStartIso)},
              lastDateNoFine: ${JSON.stringify(windowEndNoFineIso)},
              lastDateWithFine: ${JSON.stringify(windowEndWithFineIso)},
              feeSchedule: {
                regularFeePerSemester: 1000,
                supplementaryTier1Fee: 500,
                supplementaryTier2Fee: 750,
                supplementaryTier3PlusFee: 1000,
                supplementarySeminarFlatFee: 1000,
              },
            }),
          });
          if (!createNotif.body?.notification?.id) {
            throw new Error('Failed to create notification: ' + JSON.stringify(createNotif));
          }
          const notifId = createNotif.body.notification.id;

          // Load initial candidates so Regular Sem 5 registrations exist cleanly
          await j('/api/exam-notifications/' + notifId + '/candidates');

          // --- SCENARIO 1: Out-of-window insert via POST /api/exam-fees ---
          const outPush = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: 'REC-HIST-0010',
                receipt_no: 'OTH-HIST-0010',
                receipt_date: ${JSON.stringify(outOfWindowPastIso)},
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                payment_mode: 'UPI',
                payment_ref: 'TXN-HIST-0010',
                roll_no: '249029700010',
                student_name: 'Student Zero Zero One Zero',
              }],
            }),
          });
          const ledgerAfterHist = await j('/api/exam-fees?roll_no=249029700010');
          const allocsForHist = db.prepare(
            "SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE student_id = 'stu_0010'"
          ).get();
          const cand0010AfterHist = await j('/api/exam-notifications/' + notifId + '/candidates');
          const why0010 = await j('/api/exam-notifications/' + notifId + '/candidates/stu_0010/why');

          // --- SCENARIO 2: Student 249029700066 past-date fees + today fee + today duplicate fee ---
          const push66Past = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [
                {
                  receipt_id: 'REC-66-PAST-REG',
                  receipt_no: 'OTH-66-PAST-1',
                  receipt_date: ${JSON.stringify(olderPastIso)},
                  fee_head: 'Exam Fee',
                  fee_type: 'Regular',
                  amount: 1000,
                  payment_mode: 'UPI',
                  payment_ref: 'TXN-66-PAST-1',
                  roll_no: '249029700066',
                  student_name: 'Student Zero Zero Six Six',
                },
                {
                  receipt_id: 'REC-66-PAST-SUPP',
                  receipt_no: 'OTH-66-PAST-2',
                  receipt_date: ${JSON.stringify(outOfWindowPastIso)},
                  fee_head: 'UG Supply Fee',
                  fee_type: 'Supplementary',
                  amount: 500,
                  payment_mode: 'UPI',
                  payment_ref: 'TXN-66-PAST-2',
                  roll_no: '249029700066',
                  student_name: 'Student Zero Zero Six Six',
                },
              ],
            }),
          });

          const push66Today = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: 'REC-66-TODAY-1',
                receipt_no: 'OTH-66-TODAY-1',
                receipt_date: ${JSON.stringify(todayIso)},
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                payment_mode: 'UPI',
                payment_ref: 'TXN-66-TODAY-1',
                roll_no: '249029700066',
                student_name: 'Student Zero Zero Six Six',
              }],
            }),
          });
          const cand66AfterFirst = await j('/api/exam-notifications/' + notifId + '/candidates');

          // Duplicate fee detail dated TODAY only (same student 249029700066, same Exam Fee Rs 1000, distinct receipt)
          const push66Dup = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: 'REC-66-TODAY-DUP',
                receipt_no: 'OTH-66-TODAY-DUP',
                receipt_date: ${JSON.stringify(todayIso)},
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                payment_mode: 'UPI',
                payment_ref: 'TXN-66-TODAY-DUP',
                roll_no: '249029700066',
                student_name: 'Student Zero Zero Six Six',
              }],
            }),
          });
          const cand66AfterDup = await j('/api/exam-notifications/' + notifId + '/candidates');
          const ledger66 = await j('/api/exam-fees?roll_no=249029700066');
          const why66 = await j('/api/exam-notifications/' + notifId + '/candidates/stu_0066/why');

          // --- SCENARIO 3 & 4: Issued Ack -> Preview -> Delete -> Void -> Public /verify -> Tombstone -> Replace -> Reissue -> Restore & Hide-Draft ---
          await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [
                {
                  receipt_id: 'REC-11-TODAY',
                  receipt_no: 'OTH-11-TODAY',
                  receipt_date: ${JSON.stringify(todayIso)},
                  fee_head: 'Exam Fee',
                  fee_type: 'Regular',
                  amount: 1000,
                  payment_mode: 'UPI',
                  payment_ref: 'TXN-11-TODAY',
                  roll_no: '249029700011',
                  student_name: 'Student Zero Zero One One',
                },
                {
                  receipt_id: 'REC-12-PARTIAL',
                  receipt_no: 'OTH-12-PARTIAL',
                  receipt_date: ${JSON.stringify(todayIso)},
                  fee_head: 'Exam Fee',
                  fee_type: 'Regular',
                  amount: 500,
                  payment_mode: 'UPI',
                  payment_ref: 'TXN-12-PARTIAL',
                  roll_no: '249029700012',
                  student_name: 'Student Zero Zero One Two',
                },
              ],
            }),
          });

          const issue11 = await j('/api/exam-notifications/' + notifId + '/acknowledgements/issue', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ studentId: 'stu_0011' }),
          });
          if (!issue11.body.acknowledgement) {
            throw new Error('issue11 failed: ' + JSON.stringify(issue11));
          }
          const ack11 = issue11.body.acknowledgement;

          // Unauthenticated public verify BEFORE void (both by ackNo and by verificationToken)
          const verifyValidByAck = await t('/verify?ack=' + encodeURIComponent(ack11.acknowledgementNo), {
            headers: { 'x-test-unauth': '1' },
          });
          const verifyValidByToken = await t('/verify/' + encodeURIComponent(ack11.verificationToken), {
            headers: { 'x-test-unauth': '1' },
          });
          const verifyNotFoundXss = await t('/verify?ack=' + encodeURIComponent('<script>alert(1)</script>'), {
            headers: { 'x-test-unauth': '1' },
          });

          // Find receipt IDs for stu_0011 and stu_0012
          const ledger11 = await j('/api/exam-fees?roll_no=249029700011');
          const fee11Id = ledger11.body.items[0].id;
          const preview11 = await j('/api/exam-fees/delete-preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: [fee11Id] }),
          });

          // Deleting linked receipt without typed receiptNo MUST fail (400)
          const delFailNoConfirm = await j('/api/exam-fees/' + encodeURIComponent(fee11Id) + '/soft-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: 'Wrong entry <script>xss</script>' }),
          });

          // Deleting with empty reason MUST fail (400)
          const delFailNoReason = await j('/api/exam-fees/' + encodeURIComponent(fee11Id) + '/soft-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: '', confirmReceiptNo: 'OTH-11-TODAY' }),
          });

          // Valid soft-delete with typed confirmation (contains XSS chars to verify /verify HTML escaping)
          const del11Ok = await j('/api/exam-fees/' + encodeURIComponent(fee11Id) + '/soft-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reason: 'Duplicate counter bill <script>alert(9)</script>',
              confirmReceiptNo: 'OTH-11-TODAY',
            }),
          });
          if (del11Ok.status !== 200) {
            throw new Error('del11Ok failed: ' + JSON.stringify({ del11Ok, preview11 }));
          }

          // Verify default ledger/summary hide deleted, while include_deleted=1 exposes it
          const ledger11Default = await j('/api/exam-fees?roll_no=249029700011');
          const ledger11IncludeDeleted = await j('/api/exam-fees?roll_no=249029700011&include_deleted=1');
          const summaryAfterDelete = await j('/api/exam-fees/summary');

          // Verify candidate state now has ACK_VOIDED_PAYMENT_MISSING & Not Paid
          const candAfterDel11 = await j('/api/exam-notifications/' + notifId + '/candidates');
          const why11AfterDel = await j('/api/exam-notifications/' + notifId + '/candidates/stu_0011/why');

          // Unauthenticated public verify AFTER void shows VOIDED — NOT VALID & escaped void reason
          const verifyVoided = await t('/verify?ack=' + encodeURIComponent(ack11.acknowledgementNo), {
            headers: { 'x-test-unauth': '1' },
          });

          // Tombstone blocks re-push in both live and resync modes
          const repushLive = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: 'REC-11-TODAY',
                receipt_no: 'OTH-11-TODAY',
                receipt_date: ${JSON.stringify(todayIso)},
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                payment_mode: 'UPI',
                payment_ref: 'TXN-11-TODAY',
                roll_no: '249029700011',
              }],
            }),
          });
          const repushResync = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'resync',
              items: [{
                receipt_id: 'REC-11-TODAY',
                receipt_no: 'OTH-11-TODAY',
                receipt_date: ${JSON.stringify(todayIso)},
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                payment_mode: 'UPI',
                payment_ref: 'TXN-11-TODAY',
                roll_no: '249029700011',
              }],
            }),
          });

          // Push replacement receipt for stu_0011 -> becomes Paid -> explicitly Reissue Ack with replacesAckId
          await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: 'REC-11-REPLACE',
                receipt_no: 'OTH-11-REPLACE',
                receipt_date: ${JSON.stringify(todayIso)},
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                payment_mode: 'UPI',
                payment_ref: 'TXN-11-REPLACE',
                roll_no: '249029700011',
                student_name: 'Student Zero Zero One One',
              }],
            }),
          });
          const cand11ReadyReissue = await j('/api/exam-notifications/' + notifId + '/candidates');
          const reissue11 = await j('/api/exam-notifications/' + notifId + '/acknowledgements/issue', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ studentId: 'stu_0011', replacesAckId: ack11.id }),
          });
          if (!reissue11.body.acknowledgement) {
            throw new Error('reissue11 failed: ' + JSON.stringify({ reissue11, stu11: cand11ReadyReissue.body?.combined?.find((c) => c.studentId === 'stu_0011') }));
          }
          const verifyVoidedReplaced = await t('/verify?ack=' + encodeURIComponent(ack11.acknowledgementNo));

          // Restore deleted receipt -> clears deleted_at & deactivates tombstone, does NOT revive Voided ack11
          const restore11 = await j('/api/exam-fees/' + encodeURIComponent(fee11Id) + '/restore', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: 'Confirmed valid counter receipt on audit' }),
          });
          const ack11RowAfterRestore = db.prepare('SELECT status FROM exam_acknowledgements WHERE id = ?').get(ack11.id);

          // Partial Ack -> hide-draft hides from default list, visible with ?include_hidden=1; active full ack rejects hide-draft
          const issue12Partial = await j('/api/exam-notifications/' + notifId + '/acknowledgements/issue', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              studentId: 'stu_0012',
              partial: true,
              reason: 'Allowed provisional partial fee',
            }),
          });
          const ack12 = issue12Partial.body.acknowledgement;
          const hideActiveFullFail = await j(
            '/api/exam-notifications/' + notifId + '/acknowledgements/' + encodeURIComponent(reissue11.body.acknowledgement.id) + '/hide-draft',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ reason: 'Should fail on full active ack' }),
            },
          );
          const hidePartialOk = await j(
            '/api/exam-notifications/' + notifId + '/acknowledgements/' + encodeURIComponent(ack12.id) + '/hide-draft',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ reason: 'Draft partial replaced' }),
            },
          );
          const candsDefaultHiddenCheck = await j('/api/exam-notifications/' + notifId + '/candidates');
          const candsIncludeHiddenCheck = await j('/api/exam-notifications/' + notifId + '/candidates?include_hidden=1');

          // Bulk soft-delete test using two receipts for stu_0066 (OTH-66-PAST-1 + OTH-66-TODAY-DUP)
          const bulkIds = [
            ledger66.body.items.find((i) => i.receiptNo === 'OTH-66-PAST-1').id,
            ledger66.body.items.find((i) => i.receiptNo === 'OTH-66-TODAY-DUP').id,
          ];
          const bulkPreview = await j('/api/exam-fees/delete-preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: bulkIds }),
          });
          const bulkDeleteOk = await j('/api/exam-fees/bulk-soft-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: bulkIds, reason: 'Cleanup duplicate & stale receipts' }),
          });

          console.log(JSON.stringify({
            outPush,
            ledgerAfterHist,
            allocsForHist,
            cand0010AfterHist,
            why0010,
            push66Past,
            push66Today,
            cand66AfterFirst,
            push66Dup,
            cand66AfterDup,
            ledger66,
            why66,
            ack11,
            verifyValidByAck,
            verifyValidByToken,
            verifyNotFoundXss,
            preview11,
            delFailNoConfirm,
            delFailNoReason,
            del11Ok,
            ledger11Default,
            ledger11IncludeDeleted,
            summaryAfterDelete,
            candAfterDel11,
            why11AfterDel,
            verifyVoided,
            repushLive,
            repushResync,
            cand11ReadyReissue,
            reissue11,
            verifyVoidedReplaced,
            restore11,
            ack11RowAfterRestore,
            hideActiveFullFail,
            hidePartialOk,
            candsDefaultHiddenCheck,
            candsIncludeHiddenCheck,
            bulkPreview,
            bulkDeleteOk,
          }));
        } finally {
          srv.close();
        }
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
      outPush: { status: number; body: { upserted: number } };
      ledgerAfterHist: { body: { items: ExamFeeRecord[] } };
      allocsForHist: { cnt: number };
      cand0010AfterHist: { body: ExamNotificationCandidatesResponse };
      why0010: { body: { explanation: CandidatePaymentExplanationPayload } };
      push66Past: { body: { upserted: number } };
      push66Today: { body: { upserted: number } };
      cand66AfterFirst: { body: ExamNotificationCandidatesResponse };
      push66Dup: { body: { upserted: number } };
      cand66AfterDup: { body: ExamNotificationCandidatesResponse };
      ledger66: { body: { items: ExamFeeRecord[] } };
      why66: { body: { explanation: CandidatePaymentExplanationPayload } };
      ack11: ExamAcknowledgementRecord;
      verifyValidByAck: { status: number; text: string };
      verifyValidByToken: { status: number; text: string };
      verifyNotFoundXss: { status: number; text: string };
      preview11: { status: number; body: { preview: ExamFeeDeletePreview } };
      delFailNoConfirm: { status: number; body: { ok: boolean; error: string } };
      delFailNoReason: { status: number; body: { ok: boolean; error: string } };
      del11Ok: { status: number; body: { ok: boolean } & ExamFeeDeleteResult };
      ledger11Default: { body: { items: ExamFeeRecord[]; deletedCount: number } };
      ledger11IncludeDeleted: { body: { items: ExamFeeRecord[]; deletedCount: number } };
      summaryAfterDelete: { body: { ok: boolean } & ExamFeesSummaryResponse };
      candAfterDel11: { body: ExamNotificationCandidatesResponse };
      why11AfterDel: { body: { explanation: CandidatePaymentExplanationPayload } };
      verifyVoided: { status: number; text: string };
      repushLive: { body: { upserted: number; tombstoneIgnored: number } };
      repushResync: { body: { upserted: number; tombstoneIgnored: number } };
      cand11ReadyReissue: { body: ExamNotificationCandidatesResponse };
      reissue11: { status: number; body: { acknowledgement: ExamAcknowledgementRecord } };
      verifyVoidedReplaced: { status: number; text: string };
      restore11: { status: number; body: { ok: boolean } & ExamFeeRestoreResult };
      ack11RowAfterRestore: { status: string };
      hideActiveFullFail: { status: number; body: { ok: boolean } };
      hidePartialOk: { status: number; body: { ok: boolean; acknowledgements?: ExamAcknowledgementRecord[] } };
      candsDefaultHiddenCheck: { body: ExamNotificationCandidatesResponse };
      candsIncludeHiddenCheck: { body: ExamNotificationCandidatesResponse };
      bulkPreview: { status: number; body: { preview: ExamFeeDeletePreview } };
      bulkDeleteOk: { status: number; body: { ok: boolean } & ExamFeeDeleteResult };
    };

    // 0. Stage 2 backup created in workDir/backups
    const backupFiles = fs.readdirSync(path.join(workDir, 'backups'));
    assert.ok(
      backupFiles.some((f) => f.startsWith('rgil-pre-stage2-receipt-delete-') && f.endsWith('.sqlite')),
      'Stage 2 migration must create pre-migration SQLite backup',
    );

    // 1. Out-of-window receipt pushed via POST /api/exam-fees -> classified Historical at insert time, 0 allocations
    assert.equal(parsed.outPush.status, 200);
    assert.equal(parsed.outPush.body.upserted, 1);
    assert.equal(parsed.allocsForHist.cnt, 0);
    const histRec0010 = parsed.ledgerAfterHist.body.items[0];
    assert.equal(histRec0010.classification, 'Historical');
    assert.equal(histRec0010.timingClassification, 'Historical');
    assert.equal((histRec0010.allocations ?? []).length, 0);
    const cand0010 = parsed.cand0010AfterHist.body.combined!.find((c) => c.studentId === 'stu_0010')!;
    assert.equal(cand0010.feePaid, 0);
    assert.equal(cand0010.overallStatus, 'Not Paid');
    assert.equal(parsed.why0010.body.explanation.receipts[0].decision, 'not_counted');

    // 2. Student 249029700066: past receipts Historical, today receipt Paid, duplicate today receipt Unallocated + Overpaid warning
    assert.equal(parsed.push66Past.body.upserted, 2);
    assert.equal(parsed.push66Today.body.upserted, 1);
    assert.equal(parsed.push66Dup.body.upserted, 1);

    const cand66First = parsed.cand66AfterFirst.body.combined!.find((c) => c.studentId === 'stu_0066')!;
    assert.equal(cand66First.feeDue, 1000);
    assert.equal(cand66First.feePaid, 1000);
    assert.equal(cand66First.overallStatus, 'Paid');
    assert.equal(cand66First.hasOverpaymentWarning, false);

    const cand66Dup = parsed.cand66AfterDup.body.combined!.find((c) => c.studentId === 'stu_0066')!;
    assert.equal(cand66Dup.feeDue, 1000);
    assert.equal(cand66Dup.feePaid, 1000, 'Duplicate today receipt must never double-count feePaid');
    assert.equal(cand66Dup.overallStatus, 'Paid');
    assert.equal(cand66Dup.hasOverpaymentWarning, true);
    assert.equal(cand66Dup.unallocatedSurplusAmount, 1000);
    assert.deepEqual(cand66Dup.receiptNos, ['OTH-66-TODAY-1']);

    const pastReg66 = parsed.ledger66.body.items.find((i) => i.receiptNo === 'OTH-66-PAST-1')!;
    const pastSupp66 = parsed.ledger66.body.items.find((i) => i.receiptNo === 'OTH-66-PAST-2')!;
    const today66 = parsed.ledger66.body.items.find((i) => i.receiptNo === 'OTH-66-TODAY-1')!;
    const dupToday66 = parsed.ledger66.body.items.find((i) => i.receiptNo === 'OTH-66-TODAY-DUP')!;
    assert.equal(pastReg66.classification, 'Historical');
    assert.equal(pastSupp66.classification, 'Historical');
    assert.equal((pastReg66.allocations ?? []).length, 0);
    assert.equal((pastSupp66.allocations ?? []).length, 0);
    assert.equal(today66.classification, 'Allocated');
    assert.equal(dupToday66.classification, 'Unallocated');
    assert.equal(dupToday66.allocatedAmount, 0);
    assert.equal(dupToday66.unallocatedAmount, 1000);
    assert.equal((dupToday66.allocations ?? []).length, 0);
    assert.equal(parsed.why66.body.explanation.totalAllocated, 1000);
    assert.equal(parsed.why66.body.explanation.totalSurplus, 1000);

    // 3 & 4. Preview, validation, soft-delete, void, /verify, tombstones, reissue, restore, hide-draft
    assert.equal(parsed.preview11.body.preview.requiresTypedReceiptNo, true);
    assert.equal(parsed.preview11.body.preview.expectedConfirmValue, 'OTH-11-TODAY');
    assert.equal(parsed.preview11.body.preview.impactedAcknowledgements.length, 1);
    assert.equal(parsed.preview11.body.preview.affectedStudents[0].beforeFeePaid, 1000);
    assert.equal(parsed.preview11.body.preview.affectedStudents[0].afterFeePaid, 0);
    assert.equal(parsed.preview11.body.preview.affectedStudents[0].afterStatus, 'Not Paid');

    assert.equal(parsed.delFailNoConfirm.status, 400);
    assert.equal(parsed.delFailNoReason.status, 400);
    assert.equal(parsed.del11Ok.status, 200);
    assert.equal(parsed.del11Ok.body.deletedCount, 1);
    assert.equal(parsed.del11Ok.body.unlinkedAllocationsCount, 1);
    assert.equal(parsed.del11Ok.body.voidedAcknowledgements.length, 1);
    assert.equal(parsed.del11Ok.body.voidedAcknowledgements[0].acknowledgementNo, parsed.ack11.acknowledgementNo);

    // Ledger & summary exclude deleted by default
    assert.equal(parsed.ledger11Default.body.items.length, 0);
    assert.equal(parsed.ledger11Default.body.deletedCount, 1);
    assert.equal(parsed.ledger11IncludeDeleted.body.items.length, 1);
    assert.ok(Boolean(parsed.ledger11IncludeDeleted.body.items[0].deletedAt));

    // Candidate 11 after delete -> Not Paid + ACK_VOIDED_PAYMENT_MISSING
    const cand11Del = parsed.candAfterDel11.body.combined!.find((c) => c.studentId === 'stu_0011')!;
    assert.equal(cand11Del.feePaid, 0);
    assert.equal(cand11Del.overallStatus, 'Not Paid');
    assert.equal(cand11Del.acknowledgement, null);
    assert.equal(cand11Del.hasVoidedAckMissingPayment, true);
    assert.equal(cand11Del.voidedAcknowledgement?.acknowledgementNo, parsed.ack11.acknowledgementNo);
    assert.equal(parsed.candAfterDel11.body.summary.voidedAckMissingPaymentCount, 1);
    assert.equal(parsed.why11AfterDel.body.explanation.receipts.length, 1);
    assert.equal(parsed.why11AfterDel.body.explanation.receipts[0].decision, 'not_counted');

    // Public unauthenticated /verify checks
    assert.equal(parsed.verifyValidByAck.status, 200);
    assert.ok(parsed.verifyValidByAck.text.includes('VALID ACKNOWLEDGEMENT'));
    assert.equal(parsed.verifyValidByToken.status, 200);
    assert.ok(parsed.verifyValidByToken.text.includes(parsed.ack11.acknowledgementNo));

    assert.equal(parsed.verifyNotFoundXss.status, 404);
    assert.ok(parsed.verifyNotFoundXss.text.includes('NOT FOUND'));
    assert.equal(parsed.verifyNotFoundXss.text.includes('<script>alert(1)</script>'), false);

    assert.equal(parsed.verifyVoided.status, 200);
    assert.ok(parsed.verifyVoided.text.includes('VOIDED — NOT VALID'));
    assert.equal(parsed.verifyVoided.text.includes('<script>alert(9)</script>'), false);
    assert.ok(parsed.verifyVoided.text.includes('&lt;script&gt;alert(9)&lt;/script&gt;'));

    // Tombstone blocks resync & live pushes
    assert.equal(parsed.repushLive.body.tombstoneIgnored, 1);
    assert.equal(parsed.repushLive.body.upserted, 0);
    assert.equal(parsed.repushResync.body.tombstoneIgnored, 1);
    assert.equal(parsed.repushResync.body.upserted, 0);

    // Replacement receipt + explicit Reissue Ack
    const cand11Ready = parsed.cand11ReadyReissue.body.combined!.find((c) => c.studentId === 'stu_0011')!;
    assert.equal(cand11Ready.overallStatus, 'Paid');
    assert.equal(cand11Ready.voidedAcknowledgement?.id, parsed.ack11.id);

    assert.equal(parsed.reissue11.status, 201);
    assert.equal(parsed.reissue11.body.acknowledgement.replacesAckId, parsed.ack11.id);
    assert.equal(parsed.reissue11.body.acknowledgement.replacesAckNo, parsed.ack11.acknowledgementNo);
    assert.ok(parsed.verifyVoidedReplaced.text.includes(parsed.reissue11.body.acknowledgement.acknowledgementNo));

    // Restore receipt -> clears deleted_at & deactivates tombstone, preserves Voided status on ack11
    assert.equal(parsed.restore11.status, 200);
    assert.equal(parsed.restore11.body.tombstonesDeactivated, 1);
    assert.equal(parsed.ack11RowAfterRestore.status, 'Voided');

    // Hide draft/partial ack
    assert.equal(parsed.hideActiveFullFail.status, 400);
    assert.equal(parsed.hidePartialOk.status, 200);
    assert.equal(parsed.candsDefaultHiddenCheck.body.summary.hiddenAcknowledgementCount, 1);
    assert.equal(
      parsed.candsDefaultHiddenCheck.body.acknowledgements?.some((a) => a.studentId === 'stu_0012'),
      false,
    );
    assert.equal(
      parsed.candsIncludeHiddenCheck.body.acknowledgements?.some((a) => a.studentId === 'stu_0012' && Boolean(a.hiddenAt)),
      true,
    );

    // Bulk delete
    assert.equal(parsed.bulkPreview.body.preview.receiptCount, 2);
    assert.equal(parsed.bulkPreview.body.preview.expectedConfirmValue, 'DELETE 2 RECEIPTS');
    assert.equal(parsed.bulkDeleteOk.status, 200);
    assert.equal(parsed.bulkDeleteOk.body.deletedCount, 2);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Stage 2 stored column read audit: no code path reads stored exam_registrations.fee_paid or payment status', () => {
  const serverFiles = [
    path.join(process.cwd(), 'server/examNotifications.ts'),
    path.join(process.cwd(), 'server/examFees.ts'),
  ];
  for (const file of serverFiles) {
    const src = fs.readFileSync(file, 'utf8');
    // Match reading r.fee_paid or reg.fee_paid or regRow.fee_paid (outside UPDATE/INSERT/CREATE/Schema)
    const lines = src.split('\n');
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (/\b(?:r|reg|regRow|existingReg|row)\s*\.\s*fee_paid\b/.test(line)) {
        assert.fail(`Unexpected read of stored exam_registrations.fee_paid in ${file}:${idx + 1}: ${line.trim()}`);
      }
    }
  }
});
