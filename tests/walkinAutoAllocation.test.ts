import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEST_AADHAAR_KEY = crypto.randomBytes(32).toString('base64');

function runProbe(dbFile: string, probeCode: string): Record<string, any> {
  const out = execFileSync(
    process.execPath,
    [...process.execArgv, '--input-type=module', '-e', probeCode],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DB_PATH: dbFile,
        AADHAAR_KEY: TEST_AADHAAR_KEY,
      },
      encoding: 'utf8',
    },
  );
  const lines = out.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

test('Walk-in auto-allocation: first-year Sem 1 creation, same-tx triggers, FIFO/window rules, auto vs manual labels, surplus Needs Attention & manual Attach/Move/Unlink', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-walkin-auto-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    const probeCode = `
      import express from 'express';
      import { db } from './server/db.ts';
      import { makeVerhoeffAadhaar, maskAadhaar } from './server/aadhaarCrypto.ts';
      import { listExamFeeRecords, registerExamFeeRoutes } from './server/examFees.ts';
      import {
        attachExamFeeToRegistration,
        buildCandidatePaymentExplanation,
        buildNotificationCandidatesPayload,
        ensureRegistrationsAndAllocateForStudents,
        getExamNotificationById,
        moveExamFeeAllocation,
        reconcileOpenNotificationsForFeePush,
        registerExamNotificationRoutes,
        unlinkExamFeeAllocation,
        voidNotificationAcknowledgement,
      } from './server/examNotifications.ts';
      import {
        applyRegNoMappings,
        confirmFeeMatchReview,
        getIdentityNeedsAttentionSummary,
        importFirstYearStudents,
        syncStudentIdentifiers,
      } from './server/studentIdentity.ts';

      const app = express();
      app.use(express.json());
      const requireAuth = (req, _res, next) => {
        req.authUser = {
          id: 'usr_admin',
          username: 'exam_admin',
          role: 'super_admin',
          permissions: {
            canView: true, canEdit: true, canAdd: true, canDelete: true,
            canBulkUpload: true, canAccessSettings: true, canViewAuditLog: true, canManageUsers: true,
          },
        };
        next();
      };
      const requirePermission = () => (_req, _res, next) => next();

      registerExamNotificationRoutes({
        app,
        requireAuth,
        requirePermission,
        extractClientIp: () => '127.0.0.1',
        verifyExamFeeApiKey: (req) =>
          req.headers['x-api-key'] === 'test-secret-key'
            ? { ok: true }
            : { ok: false, status: 401, error: 'Invalid key' },
      });
      registerExamFeeRoutes({
        app,
        requireAuth,
        requirePermission,
        extractClientIp: () => '127.0.0.1',
        verifyExamFeeApiKey: (req) =>
          req.headers['x-api-key'] === 'test-secret-key'
            ? { ok: true }
            : { ok: false, status: 401, error: 'Invalid key' },
      });

      const srv = app.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const j = async (url, opts) => {
          const r = await fetch(base + url, opts);
          return { status: r.status, body: await r.json() };
        };

        try {
          const todayStr = new Date().toISOString().slice(0, 10);
          const nowIso = todayStr + 'T05:00:00.000Z';
          const receiptDate = todayStr;
          const applyFrom = new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10);
          const lastDateNoFine = new Date(Date.now() + 15 * 86_400_000).toISOString().slice(0, 10);
          const lastDateWithFine = new Date(Date.now() + 25 * 86_400_000).toISOString().slice(0, 10);

          const aadZzTwo = makeVerhoeffAadhaar('51928374651');
          const aadTypoStu = makeVerhoeffAadhaar('62938475102');
          const aadTypoEntered = aadTypoStu.slice(0, 5) + String((Number(aadTypoStu[5]) + 1) % 10) + aadTypoStu.slice(6);
          const aadReviewStu = makeVerhoeffAadhaar('73948561203');
          const aadBulkStu = makeVerhoeffAadhaar('84951627304');

          const insertStudent = (opts) => {
            const stuObj = {
              id: opts.id,
              regNo: opts.regNo || '',
              regNoPending: !opts.regNo,
              admissionNo: opts.admissionNo || '',
              fullName: opts.fullName,
              fatherName: opts.fatherName || 'FATHER',
              dob: '2005-05-05',
              course: opts.course || 'LL.B. (3-Year)',
              batch: opts.batch || '2026-29',
              status: 'Provisional',
              cgpa: 0,
              percentage: 0,
              studentClass: opts.semestersEntered ? '3rd Year' : '1st Year (Sem 1)',
              semestersEntered: opts.semestersEntered || 0,
              totalSemesters: 6,
              arrearsCount: 0,
              aadhaarMasked: opts.rawAadhaar ? maskAadhaar(opts.rawAadhaar) : '',
              deleted: false,
            };
            db.prepare(\`
              INSERT INTO students (
                id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_hmac, aadhaar_consent_note,
                course, batch, status, deleted, data_json, owner_id, created_at, updated_at
              ) VALUES (?, ?, ?, '', '', '', '', ?, ?, 'Provisional', 0, ?, 'usr_admin', ?, ?)
            \`).run(
              opts.id,
              opts.regNo ? opts.regNo : null,
              opts.admissionNo || '',
              stuObj.course,
              stuObj.batch,
              JSON.stringify(stuObj),
              nowIso,
              nowIso,
            );
            syncStudentIdentifiers({
              studentId: opts.id,
              regNo: opts.regNo || '',
              admissionNo: opts.admissionNo || '',
              rawAadhaar: opts.rawAadhaar || '',
              source: 'test_seed',
            });
          };

          // Seed an already-registered student so the open notification ALREADY has exam_registrations rows
          insertStudent({
            id: 'stu_other_sem1',
            regNo: '269029700001',
            admissionNo: 'RGIL-2026-001',
            fullName: 'EXISTING OTHER STUDENT',
            rawAadhaar: '',
          });

          // Even if batch_semester_progress for LLB|2026-29 had drifted to Sem 2 (e.g. Feb 2027),
          // first-year student without regNo & without results must still resolve to Sem 1!
          db.prepare(\`
            INSERT INTO batch_semester_progress (
              id, programme, course_key, batch, current_semester, additional_semesters_json,
              highest_result_semester, confirmed, history_json, updated_by, updated_at
            ) VALUES ('bp_llb_2026', 'LL.B. (3-Year)', 'LLB', '2026-29', 2, '[]', 0, 0, '[]', 'system', ?)
          \`).run(nowIso);

          // Open notification covering LL.B. Sem 1
          const createNotif = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'AKNU/2027/I-SEM',
              title: 'AKNU I Semester, Regular & Backlog, February 2027',
              sessionLabel: 'Feb 2027',
              semestersByProgramme: { LLB: [1, 3], BALLB: [] },
              status: 'open',
              applyFrom,
              startDate: applyFrom,
              lastDateNoFine,
              lastDateWithFine,
              feeSchedule: {
                regularFeePerSemester: 1000,
                supplementaryTier1Fee: 500,
                supplementaryTier2Fee: 750,
                supplementaryTier3PlusFee: 1000,
                supplementarySeminarFlatFee: 1000,
              },
            }),
          });
          const notifId = createNotif.body.notification.id;

          // Now insert "ZZ TEST STUDENT TWO" AFTER the open notification already has registrations for stu_other_sem1
          // (so hasRegs === true, and ZZ TEST STUDENT TWO has NO exam_registrations row yet!)
          insertStudent({
            id: 'stu_zz_two',
            admissionNo: 'RGIL-2026-002',
            fullName: 'ZZ TEST STUDENT TWO',
            fatherName: 'TEST FATHER',
            rawAadhaar: aadZzTwo,
          });
          insertStudent({
            id: 'stu_typo_one',
            admissionNo: 'RGIL-2026-003',
            fullName: 'TYPO TEST STUDENT',
            fatherName: 'TYPO FATHER',
            rawAadhaar: aadTypoStu,
          });

          // Confirm ZZ TEST STUDENT TWO had zero exam_registrations BEFORE walk-in receipt
          const regsBeforeZzTwo = db
            .prepare('SELECT COUNT(*) AS cnt FROM exam_registrations WHERE student_id = ?')
            .get('stu_zz_two').cnt;

          // 1. Push walk-in receipt for ZZ TEST STUDENT TWO
          const pushZzTwo = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: '',
                receipt_no: 'OFF-C1-WK-001',
                receipt_date: receiptDate,
                counter: 'Counter 1',
                payment_mode: 'Online',
                payment_ref: 'UPI-ZZ-1',
                academic_year: '2026-27',
                student_name: 'ZZ TEST STUDENT TWO',
                aadhaar_no: aadZzTwo,
                roll_no: '',
                father_name: '',
                course: '',
                batch: '',
                fee_student_id: '0',
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                capture: 'live',
                entry_kind: 'walkin',
              }],
            }),
          });

          const regsAfterZzTwo = db
            .prepare('SELECT id, kind, semester, fee_due, fee_paid, status FROM exam_registrations WHERE notification_id = ? AND student_id = ?')
            .all(notifId, 'stu_zz_two');
          const allocsZzTwo = db
            .prepare('SELECT id, exam_fee_id, kind, semester, allocated_amount, match_mode, status FROM exam_fee_allocations WHERE notification_id = ? AND student_id = ?')
            .all(notifId, 'stu_zz_two');
          const whyZzTwo = buildCandidatePaymentExplanation(notifId, 'stu_zz_two');
          const ledgerZzTwo = listExamFeeRecords({ includeDeleted: false, search: 'OFF-C1-WK-001' }).items;

          // 2. Push 1-digit typo walk-in receipt -> auto_linked_corrected + auto-allocated immediately
          const pushTypo = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: '',
                receipt_no: 'OFF-C1-TYPO-002',
                receipt_date: receiptDate,
                counter: 'Counter 1',
                payment_mode: 'Online',
                payment_ref: 'UPI-TYPO-2',
                academic_year: '2026-27',
                student_name: 'TYPO TEST STUDENT',
                aadhaar_no: aadTypoEntered,
                roll_no: '',
                father_name: '',
                course: '',
                batch: '',
                fee_student_id: '0',
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                capture: 'live',
                entry_kind: 'walkin',
              }],
            }),
          });
          const allocsTypo = db
            .prepare('SELECT id, allocated_amount, match_mode, status FROM exam_fee_allocations WHERE notification_id = ? AND student_id = ?')
            .all(notifId, 'stu_typo_one');

          // 3. Second receipt for ZZ TEST STUDENT TWO (Rs 1000 when Sem 1 is already paid) -> stays Unallocated & appears in Needs Attention
          const pushZzSurplus = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: '',
                receipt_no: 'OFF-C1-DUP-003',
                receipt_date: receiptDate,
                counter: 'Counter 1',
                payment_mode: 'Online',
                payment_ref: 'UPI-ZZ-DUP',
                academic_year: '2026-27',
                student_name: 'ZZ TEST STUDENT TWO',
                aadhaar_no: aadZzTwo,
                roll_no: '',
                father_name: '',
                course: '',
                batch: '',
                fee_student_id: '0',
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                capture: 'live',
                entry_kind: 'walkin',
              }],
            }),
          });
          const dupLedgerItem = listExamFeeRecords({ includeDeleted: false, search: 'OFF-C1-DUP-003' }).items[0];
          const attentionAfterDup = getIdentityNeedsAttentionSummary();

          // 4. Review Match confirmation auto-allocates in same transaction
          insertStudent({
            id: 'stu_rev_one',
            admissionNo: 'RGIL-2026-004',
            fullName: 'REVIEW MATCH STUDENT',
            rawAadhaar: aadReviewStu,
          });
          const pushConflict = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: '',
                receipt_no: 'OFF-C1-REV-004',
                receipt_date: receiptDate,
                counter: 'Counter 1',
                payment_mode: 'Cash',
                payment_ref: '',
                academic_year: '2026-27',
                student_name: 'QZXV BNMK',
                aadhaar_no: aadReviewStu,
                roll_no: '',
                father_name: '',
                course: '',
                batch: '',
                fee_student_id: '0',
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                capture: 'live',
                entry_kind: 'walkin',
              }],
            }),
          });
          const conflictReview = db
            .prepare("SELECT id FROM fee_match_reviews WHERE receipt_no = 'OFF-C1-REV-004'")
            .get();
          confirmFeeMatchReview({
            reviewId: conflictReview.id,
            studentId: 'stu_rev_one',
            note: 'Confirmed parent paid',
            actor: { id: 'usr_admin', username: 'exam_admin', role: 'super_admin' },
          });
          const allocsRev = db
            .prepare('SELECT id, allocated_amount, match_mode, status FROM exam_fee_allocations WHERE notification_id = ? AND student_id = ?')
            .all(notifId, 'stu_rev_one');

          // 5. Waiting walk-in receipt arrives BEFORE bulk first-year import -> import auto-links & auto-allocates in same tx
          await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: '',
                receipt_no: 'OFF-C1-WAIT-005',
                receipt_date: receiptDate,
                counter: 'Counter 1',
                payment_mode: 'UPI',
                payment_ref: 'UPI-WAIT-5',
                academic_year: '2026-27',
                student_name: 'BULK FIRST YEAR STUDENT',
                aadhaar_no: aadBulkStu,
                roll_no: '',
                father_name: '',
                course: '',
                batch: '',
                fee_student_id: '0',
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                capture: 'live',
                entry_kind: 'walkin',
              }],
            }),
          });
          const importRes = importFirstYearStudents({
            fileName: 'fy-auto.xlsx',
            rows: [{
              rowNumber: 1,
              admission_no: 'RGIL-2026-005',
              fullName: 'BULK FIRST YEAR STUDENT',
              father_name: 'BULK FATHER',
              dob: '2005-09-09',
              gender: 'Female',
              course: 'LL.B. (3-Year)',
              batch: '2026-29',
              aadhaar: aadBulkStu,
            }],
            actor: { id: 'usr_admin', username: 'exam_admin', role: 'super_admin' },
          });
          const bulkStuId = importRes.students[0].id;
          const allocsBulk = db
            .prepare('SELECT id, allocated_amount, match_mode, status FROM exam_fee_allocations WHERE notification_id = ? AND student_id = ?')
            .all(notifId, bulkStuId);

          // 6. Register number mapping allocates waiting register-number receipt & FIFO multi-semester Regular receipt (lowest Sem first)
          // Seed a 2nd/3rd year student with Regular Sem 1 + Sem 3 eligible? Let's test waiting regular fee linked by regNo mapping:
          insertStudent({
            id: 'stu_map_wait',
            admissionNo: 'RGIL-2026-006',
            fullName: 'MAPPING WAIT STUDENT',
            rawAadhaar: '',
          });
          await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: 'RF-MAP-006',
                receipt_no: 'OFF-C1-MAP-006',
                receipt_date: receiptDate,
                counter: 'Counter 1',
                payment_mode: 'Online',
                payment_ref: 'TXN-MAP-6',
                academic_year: '2026-27',
                student_name: 'MAPPING WAIT STUDENT',
                roll_no: '269029700006',
                father_name: 'FATHER',
                course: 'LL.B. (3-Year)',
                batch: '2026-29',
                fee_student_id: '9006',
                fee_head: 'UG Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                capture: 'live',
              }],
            }),
          });
          const mapRes = applyRegNoMappings({
            fileName: 'regmap.xlsx',
            rows: [{ rowNumber: 1, admission_no: 'RGIL-2026-006', register_no: '269029700006', student_name: 'MAPPING WAIT STUDENT' }],
            actor: { id: 'usr_admin', username: 'exam_admin', role: 'super_admin' },
          });
          const allocsMap = db
            .prepare('SELECT id, allocated_amount, match_mode, status FROM exam_fee_allocations WHERE notification_id = ? AND student_id = ?')
            .all(notifId, 'stu_map_wait');

          // 7. Void auto-issued ack first (ack protection), then manual Unlink stays unlinked on re-run, and Manual Attach sets match_mode = 'manual'
          const zzTwoAck = db
            .prepare("SELECT id FROM exam_acknowledgements WHERE notification_id = ? AND student_id = 'stu_zz_two' AND status = 'Issued'")
            .get(notifId);
          if (zzTwoAck?.id) {
            voidNotificationAcknowledgement({
              notificationId: notifId,
              ackId: zzTwoAck.id,
              reason: 'Void auto-issued ack to test manual unlink hold',
              actor: { id: 'usr_admin', username: 'exam_admin', role: 'super_admin' },
            });
          }
          const firstAllocId = allocsZzTwo[0].id;
          unlinkExamFeeAllocation({
            allocationId: firstAllocId,
            reason: 'Testing manual unlink hold',
            actor: { id: 'usr_admin', username: 'exam_admin', role: 'super_admin' },
          });
          reconcileOpenNotificationsForFeePush({
            feeIds: [ledgerZzTwo[0].id],
            matchedStudentIds: ['stu_zz_two'],
            actorUsername: 'fee-counter',
          });
          // Since second receipt OFF-C1-DUP-003 has not been manually unlinked, it auto-allocates; OR wait:
          // Check that the manually unlinked fee OFF-C1-WK-001 did NOT re-allocate to the same reg!
          const firstFeeReallocCheck = db
            .prepare("SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE exam_fee_id = ? AND status = 'active'")
            .get(ledgerZzTwo[0].id).cnt;

          // Re-attach manually using attachExamFeeToRegistration
          // First create a fresh open notification for Sem 3 to test manual Attach + Move cleanly without interfering with Sem 1
          const notifSem3Res = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'AKNU/2027/S3-MAN',
              title: 'AKNU Sem 3 Manual Test',
              sessionLabel: 'Feb 2027',
              semestersByProgramme: { LLB: [3], BALLB: [] },
              status: 'open',
              applyFrom,
              startDate: applyFrom,
              lastDateNoFine,
              lastDateWithFine,
              feeSchedule: { regularFeePerSemester: 1000, supplementaryTier1Fee: 500, supplementaryTier2Fee: 750, supplementaryTier3PlusFee: 1000, supplementarySeminarFlatFee: 1000 },
            }),
          });
          const notifSem3Id = notifSem3Res.body.notification.id;
          // Insert a manual registration for ZZ Two on Sem 3 so we can test manual Attach on unallocated receipt
          const manualRegId = 'reg_manual_sem3';
          db.prepare(\`
            INSERT INTO exam_registrations (id, notification_id, student_id, roll_no, kind, semester, papers_snapshot_json, fee_due, fee_paid, status, created_at, updated_at)
            VALUES (?, ?, 'stu_zz_two', '', 'Regular', 3, '[]', 1000, 0, 'Eligible', ?, ?)
          \`).run(manualRegId, notifSem3Id, nowIso, nowIso);
          const manualAttachRes = attachExamFeeToRegistration({
            examFeeId: ledgerZzTwo[0].id,
            registrationId: manualRegId,
            reason: 'Manual override attach',
            actor: { id: 'usr_admin', username: 'exam_admin', role: 'super_admin' },
          });
          const whySem3 = buildCandidatePaymentExplanation(notifSem3Id, 'stu_zz_two');

          // Also verify Move still works cleanly
          const manualRegMoveId = 'reg_manual_sem5';
          db.prepare(\`
            INSERT INTO exam_registrations (id, notification_id, student_id, roll_no, kind, semester, papers_snapshot_json, fee_due, fee_paid, status, created_at, updated_at)
            VALUES (?, ?, 'stu_zz_two', '', 'Regular', 5, '[]', 1000, 0, 'Eligible', ?, ?)
          \`).run(manualRegMoveId, notifSem3Id, nowIso, nowIso);
          const moveRes = moveExamFeeAllocation({
            allocationId: manualAttachRes.allocation.id,
            targetRegistrationId: manualRegMoveId,
            reason: 'Moved to Sem 5',
            actor: { id: 'usr_admin', username: 'exam_admin', role: 'super_admin' },
          });

          // 8. Check FIFO lowest-semester & oldest-receipt ordering + payment window enforcement + fee-type separation
          // Create student with Sem 1 & Sem 2 Regular via manual override, plus an out-of-window receipt + Supplementary receipt
          insertStudent({
            id: 'stu_fifo',
            regNo: '269029600088',
            admissionNo: 'RGIL-2026-088',
            fullName: 'FIFO ORDER STUDENT',
            course: 'B.A. LL.B. (5-Year)',
            batch: '2026-31',
            rawAadhaar: '',
          });
          db.prepare(\`
            INSERT INTO student_semester_overrides (student_id, override_semester, additional_semesters_json, reason, updated_by, updated_at)
            VALUES ('stu_fifo', 1, '[2]', 'Both Sem 1 and Sem 2 Regular', 'exam_admin', ?)
          \`).run(nowIso);
          const notifFifoRes = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'AKNU/2027/FIFO',
              title: 'AKNU FIFO Test',
              sessionLabel: 'Feb 2027',
              semestersByProgramme: { LLB: [], BALLB: [1, 2] },
              status: 'open',
              applyFrom: '2026-12-20',
              startDate: '2026-12-20',
              lastDateNoFine: '2027-01-10',
              lastDateWithFine: '2027-01-20',
              feeSchedule: { regularFeePerSemester: 1000, supplementaryTier1Fee: 500, supplementaryTier2Fee: 750, supplementaryTier3PlusFee: 1000, supplementarySeminarFlatFee: 1000 },
            }),
          });
          const notifFifoId = notifFifoRes.body.notification.id;
          // Push: out-of-window receipt (2026-11-01), Supplementary receipt, and Regular Rs 1500 receipt (1000 -> Sem 2, 500 surplus left unallocated)
          await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [
                {
                  receipt_id: 'RF-OOW-1', receipt_no: 'OOW-1', receipt_date: '2026-11-01',
                  counter: 'C1', payment_mode: 'Cash', payment_ref: '', academic_year: '2026-27',
                  student_name: 'FIFO ORDER STUDENT', roll_no: '269029600088', father_name: 'F',
                  course: 'B.A. LL.B. (5-Year)', batch: '2026-31', fee_student_id: '88',
                  fee_head: 'Exam Fee', fee_type: 'Regular', amount: 1000, capture: 'live',
                },
                {
                  receipt_id: 'RF-SUPP-2', receipt_no: 'SUPP-2', receipt_date: '2026-12-22',
                  counter: 'C1', payment_mode: 'Cash', payment_ref: '', academic_year: '2026-27',
                  student_name: 'FIFO ORDER STUDENT', roll_no: '269029600088', father_name: 'F',
                  course: 'B.A. LL.B. (5-Year)', batch: '2026-31', fee_student_id: '88',
                  fee_head: 'UG Supply Fee', fee_type: 'Supplementary', amount: 500, capture: 'live',
                },
                {
                  receipt_id: 'RF-REG-OLDER', receipt_no: 'REG-OLDER', receipt_date: '2026-12-23',
                  counter: 'C1', payment_mode: 'Online', payment_ref: 'T1', academic_year: '2026-27',
                  student_name: 'FIFO ORDER STUDENT', roll_no: '269029600088', father_name: 'F',
                  course: 'B.A. LL.B. (5-Year)', batch: '2026-31', fee_student_id: '88',
                  fee_head: 'Exam Fee', fee_type: 'Regular', amount: 1000, capture: 'live',
                },
                {
                  receipt_id: 'RF-REG-NEWER-OVER', receipt_no: 'REG-NEWER', receipt_date: '2026-12-25',
                  counter: 'C1', payment_mode: 'Online', payment_ref: 'T2', academic_year: '2026-27',
                  student_name: 'FIFO ORDER STUDENT', roll_no: '269029600088', father_name: 'F',
                  course: 'B.A. LL.B. (5-Year)', batch: '2026-31', fee_student_id: '88',
                  fee_head: 'Exam Fee', fee_type: 'Regular', amount: 1500, capture: 'live',
                },
              ],
            }),
          });
          const fifoAllocs = db
            .prepare(\`
              SELECT efa.semester, efa.allocated_amount, efa.match_mode, ef.receipt_no
              FROM exam_fee_allocations efa
              INNER JOIN exam_fees ef ON ef.id = efa.exam_fee_id
              WHERE efa.notification_id = ? AND efa.student_id = 'stu_fifo' AND efa.status = 'active'
              ORDER BY efa.semester ASC, ef.receipt_date ASC
            \`)
            .all(notifFifoId);
          const finalAttention = getIdentityNeedsAttentionSummary();

          console.log(JSON.stringify({
            regsBeforeZzTwo,
            pushZzTwo: pushZzTwo.body,
            regsAfterZzTwo,
            allocsZzTwo,
            whyZzTwo,
            ledgerZzTwo: ledgerZzTwo[0],
            pushTypo: pushTypo.body,
            allocsTypo,
            pushZzSurplus: pushZzSurplus.body,
            dupLedgerItem,
            attentionAfterDup,
            pushConflict: pushConflict.body,
            allocsRev,
            importRes,
            allocsBulk,
            mapRes,
            allocsMap,
            firstFeeReallocCheck,
            manualAttachRes,
            whySem3,
            moveRes,
            fifoAllocs,
            finalAttention,
          }));
        } finally {
          srv.close();
        }
      });
    `;

    const data = runProbe(dbFile, probeCode);

    // 1. ZZ TEST STUDENT TWO: had 0 exam_registrations before push -> auto-created Sem 1 Regular & auto-allocated in same tx
    assert.equal(data.regsBeforeZzTwo, 0);
    assert.equal(data.pushZzTwo.upserted, 1);
    assert.equal(data.regsAfterZzTwo.length, 1);
    assert.equal(data.regsAfterZzTwo[0].kind, 'Regular');
    assert.equal(data.regsAfterZzTwo[0].semester, 1);
    assert.equal(data.regsAfterZzTwo[0].fee_due, 1000);
    assert.equal(data.regsAfterZzTwo[0].fee_paid, 1000);
    assert.equal(data.regsAfterZzTwo[0].status, 'Acknowledged');

    assert.equal(data.allocsZzTwo.length, 1);
    assert.equal(data.allocsZzTwo[0].match_mode, 'auto');
    assert.equal(data.allocsZzTwo[0].allocated_amount, 1000);

    // Ledger & Why-this-status show auto
    assert.equal(data.ledgerZzTwo.classification, 'Allocated');
    assert.equal(data.ledgerZzTwo.timingClassification, 'Live');
    assert.equal(data.ledgerZzTwo.allocations[0].matchMode, 'auto');
    assert.equal(data.whyZzTwo.receipts[0].decision, 'counted');
    assert.equal(data.whyZzTwo.receipts[0].allocations[0].matchMode, 'auto');
    assert.match(data.whyZzTwo.receipts[0].reason, /, auto\)/);

    // 2. Typo walk-in auto-linked & auto-allocated immediately
    assert.equal(data.pushTypo.results[0].status, 'auto_linked_corrected');
    assert.equal(data.allocsTypo.length, 1);
    assert.equal(data.allocsTypo[0].allocated_amount, 1000);
    assert.equal(data.allocsTypo[0].match_mode, 'auto');

    // 3. Second receipt stays Unallocated + appears in Needs Attention as Overpaid or unallocated receipt
    assert.equal(data.dupLedgerItem.classification, 'Unallocated');
    assert.equal(data.dupLedgerItem.allocatedAmount, 0);
    const zzDupAttention = data.attentionAfterDup.overpaidOrUnallocatedReceipts.find(
      (x: any) => x.receiptNo === 'OFF-C1-DUP-003',
    );
    assert.ok(zzDupAttention, 'Unallocated second receipt must appear in Needs Attention');
    assert.match(zzDupAttention.reason, /^Overpaid or unallocated receipt:/);

    // 4. Review Match confirmation allocates in same tx
    assert.equal(data.pushConflict.conflictCount, 1);
    assert.equal(data.allocsRev.length, 1);
    assert.equal(data.allocsRev[0].allocated_amount, 1000);
    assert.equal(data.allocsRev[0].match_mode, 'auto');

    // 5. First-year bulk import re-matches waiting walk-in receipt & allocates in same tx
    assert.equal(data.importRes.autoLinkedFeesCount, 1);
    assert.equal(data.allocsBulk.length, 1);
    assert.equal(data.allocsBulk[0].allocated_amount, 1000);

    // 6. Register number mapping links waiting receipt & allocates in same tx
    assert.equal(data.mapRes.autoLinkedFeesCount, 1);
    assert.equal(data.allocsMap.length, 1);
    assert.equal(data.allocsMap[0].allocated_amount, 1000);

    // 7. Manual unlink prevents auto re-allocation; manual attach & move set match_mode = 'manual' & reflect in Why-this-status
    assert.equal(data.firstFeeReallocCheck, 0);
    assert.equal(data.manualAttachRes.allocation.matchMode, 'manual');
    assert.equal(data.whySem3.receipts[0].allocations[0].matchMode, 'manual');
    assert.match(data.whySem3.receipts[0].reason, /, manual\)/);
    assert.equal(data.moveRes.attached.semester, 5);
    assert.equal(data.moveRes.attached.matchMode, 'manual');

    // 8. FIFO lowest semester first + oldest receipt first + surplus left unallocated + Needs Attention
    // REG-OLDER (Rs 1000) fills Sem 1; REG-NEWER (Rs 1500) fills Sem 2 (Rs 1000) with Rs 500 surplus unallocated; OOW-1 & SUPP-2 are untouched
    assert.equal(data.fifoAllocs.length, 2);
    assert.equal(data.fifoAllocs[0].semester, 1);
    assert.equal(data.fifoAllocs[0].receipt_no, 'REG-OLDER');
    assert.equal(data.fifoAllocs[0].allocated_amount, 1000);
    assert.equal(data.fifoAllocs[1].semester, 2);
    assert.equal(data.fifoAllocs[1].receipt_no, 'REG-NEWER');
    assert.equal(data.fifoAllocs[1].allocated_amount, 1000);

    const fifoSurplusItem = data.finalAttention.overpaidOrUnallocatedReceipts.find(
      (x: any) => x.receiptNo === 'REG-NEWER',
    );
    assert.ok(fifoSurplusItem, 'Partially allocated overpaid receipt must appear in Needs Attention');
    assert.equal(fifoSurplusItem.allocatedAmount, 1000);
    assert.equal(fifoSurplusItem.unallocatedAmount, 500);
    assert.match(fifoSurplusItem.reason, /^Overpaid or unallocated receipt:/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
