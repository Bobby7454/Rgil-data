import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEST_AADHAAR_KEY = crypto.randomBytes(32).toString('base64');

function runProbe(
  dbFile: string,
  probeCode: string,
  extraEnv: Record<string, string> = {},
): Record<string, any> {
  const out = execFileSync(
    process.execPath,
    [...process.execArgv, '--input-type=module', '-e', probeCode],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DB_PATH: dbFile,
        AADHAAR_KEY: TEST_AADHAAR_KEY,
        ...extraEnv,
      },
      encoding: 'utf8',
    },
  );
  const lines = out.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

const SHARED_PROBE_PREAMBLE = `
  import express from 'express';
  import { db } from './server/db.ts';
  import { updateAutomationSettings } from './server/automationHub.ts';
  import { listExamFeeRecords, registerExamFeeRoutes } from './server/examFees.ts';
  import {
    attachExamFeeToRegistration,
    buildNotificationCandidatesPayload,
    getExamNotificationById,
    registerExamNotificationRoutes,
  } from './server/examNotifications.ts';
  import { syncStudentIdentifiers } from './server/studentIdentity.ts';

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
  const verifyKey = (req) =>
    req.headers['x-api-key'] === 'test-secret-key'
      ? { ok: true }
      : { ok: false, status: 401, error: 'Invalid key' };

  registerExamNotificationRoutes({
    app,
    requireAuth,
    requirePermission,
    extractClientIp: () => '127.0.0.1',
    verifyExamFeeApiKey: verifyKey,
  });
  registerExamFeeRoutes({
    app,
    requireAuth,
    requirePermission,
    extractClientIp: () => '127.0.0.1',
    verifyExamFeeApiKey: verifyKey,
  });

  const nowIso = '2026-12-26T05:00:00.000Z';
  const insertLlbStudent = (opts) => {
    const stuObj = {
      id: opts.id,
      regNo: opts.regNo,
      regNoPending: false,
      admissionNo: opts.admissionNo || '',
      fullName: opts.fullName,
      fatherName: 'PARENT',
      dob: '2004-04-04',
      course: 'LL.B. (3-Year)',
      batch: opts.batch || '2025-28',
      status: opts.status || 'Provisional',
      cgpa: 7.0,
      percentage: 70,
      studentClass: '2nd Year',
      semestersEntered: 2,
      totalSemesters: 6,
      arrearsCount: opts.arrearsCount || 0,
      aadhaarMasked: '',
      deleted: false,
    };
    db.prepare(\`
      INSERT INTO students (
        id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_hmac, aadhaar_consent_note,
        course, batch, status, deleted, data_json, owner_id, created_at, updated_at
      ) VALUES (?, ?, ?, '', '', '', '', 'LL.B. (3-Year)', ?, ?, 0, ?, 'usr_admin', ?, ?)
    \`).run(
      opts.id,
      opts.regNo,
      opts.admissionNo || '',
      stuObj.batch,
      stuObj.status,
      JSON.stringify(stuObj),
      nowIso,
      nowIso,
    );
    syncStudentIdentifiers({
      studentId: opts.id,
      regNo: opts.regNo,
      admissionNo: opts.admissionNo || '',
      source: 'test_seed',
    });
  };

  const insertFailResult = (id, studentId, regNo, semester, paperCode, subject) => {
    db.prepare(\`
      INSERT INTO results (id, student_id, reg_no, semester, paper_code, status, data_json, owner_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'Fail', ?, 'usr_admin', ?, ?)
    \`).run(
      id,
      studentId,
      regNo,
      semester,
      paperCode,
      JSON.stringify({
        id,
        studentId,
        regNo,
        studentName: 'STUDENT',
        course: 'LL.B. (3-Year)',
        batch: '2025-28',
        semester,
        session: 'Jul 2026',
        paperCode,
        subject,
        internalMarks: 10,
        externalMarks: 20,
        totalMarks: 30,
        credits: 6,
        grade: 'F',
        gradePoint: 0,
        status: 'Fail',
        attempts: 1,
        clearedThrough: 'Not cleared',
        clearedDate: '',
      }),
      nowIso,
      nowIso,
    );
  };
`;

test('Stage 1 Exact-Fit Solver: Regular+Supp split in both arrival orders, ambiguous tie + semester_hint + confirm + change-semester, mismatch FIFO, surplus apply, manual/unlink/issued-ack preservation', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-stage1-alloc-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    const res = runProbe(
      dbFile,
      `
      ${SHARED_PROBE_PREAMBLE}

      const srv = app.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const j = async (url, opts) => {
          const r = await fetch(base + url, opts);
          const text = await r.text();
          let body = text;
          try { body = JSON.parse(text); } catch {}
          return { status: r.status, headers: Object.fromEntries(r.headers.entries()), body };
        };

        try {
          db.prepare(\`
            INSERT INTO batch_semester_progress (
              id, programme, course_key, batch, current_semester, additional_semesters_json,
              highest_result_semester, confirmed, history_json, updated_by, updated_at
            ) VALUES ('bp_llb_25', 'LL.B. (3-Year)', 'LLB', '2025-28', 3, '[]', 2, 1, '[]', 'admin', ?)
          \`).run(nowIso);

          // Student A: Regular Sem 3 (Rs 1000) + Supp Sem 1 (Rs 500) -> Reg first, Supp second
          insertLlbStudent({ id: 'stu_order_a', regNo: '259029700001', fullName: 'ORDER A STUDENT', arrearsCount: 1 });
          insertFailResult('res_a_s1', 'stu_order_a', '259029700001', 1, 'LLB-S1-01', 'Jurisprudence');

          // Student B: Regular Sem 3 (Rs 1000) + Supp Sem 1 (Rs 500) -> Supp FIRST, Reg SECOND (reverse arrival order)
          insertLlbStudent({ id: 'stu_order_b', regNo: '259029700002', fullName: 'ORDER B STUDENT', arrearsCount: 1 });
          insertFailResult('res_b_s1', 'stu_order_b', '259029700002', 1, 'LLB-S1-01', 'Jurisprudence');

          // Student C: Ambiguous tie: Supp Sem 1 (Rs 500) + Supp Sem 2 (Rs 500)
          insertLlbStudent({ id: 'stu_tie_c', regNo: '259029700003', fullName: 'AMBIGUOUS TIE C', arrearsCount: 2 });
          insertFailResult('res_c_s1', 'stu_tie_c', '259029700003', 1, 'LLB-S1-01', 'Jurisprudence');
          insertFailResult('res_c_s2', 'stu_tie_c', '259029700003', 2, 'LLB-S2-01', 'Constitutional Law II');

          // Student D: Ambiguous tie WITH semester_hint = 2
          insertLlbStudent({ id: 'stu_hint_d', regNo: '259029700004', fullName: 'SEM HINT D', arrearsCount: 2 });
          insertFailResult('res_d_s1', 'stu_hint_d', '259029700004', 1, 'LLB-S1-01', 'Jurisprudence');
          insertFailResult('res_d_s2', 'stu_hint_d', '259029700004', 2, 'LLB-S2-01', 'Constitutional Law II');

          // Student E: Mismatch amount Rs 400 against Sem 1 (500) + Sem 3 (1000)
          insertLlbStudent({ id: 'stu_mismatch_e', regNo: '259029700005', fullName: 'MISMATCH E', arrearsCount: 1 });
          insertFailResult('res_e_s1', 'stu_mismatch_e', '259029700005', 1, 'LLB-S1-01', 'Jurisprudence');

          // Student F: Combined single receipt Rs 1500 under Exam Fee Regular (Regular 1000 + Supp 500) -> cross-type surplus suggestion
          insertLlbStudent({ id: 'stu_surplus_f', regNo: '259029700006', fullName: 'SURPLUS F', arrearsCount: 1 });
          insertFailResult('res_f_s1', 'stu_surplus_f', '259029700006', 1, 'LLB-S1-01', 'Jurisprudence');

          // Create open notification covering LLB Sem 3 Regular + extra supp Sem 1, 2
          const createNotif = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'AKNU/2026/DEC-STAGE1',
              title: 'LL.B Dec 2026 Stage 1 Test',
              sessionLabel: 'Dec 2026',
              semestersByProgramme: { LLB: [3], BALLB: [] },
              extraSupplementaryByProgramme: { LLB: [1, 2], BALLB: [] },
              status: 'open',
              applyFrom: '2026-12-20',
              startDate: '2026-12-20',
              lastDateNoFine: '2027-01-10',
              lastDateWithFine: '2027-01-20',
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

          const pushFee = (item) => j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({ source: 'fee-counter', capture: 'live', items: [item] }),
          });

          // 1. Order A: Reg 1000 first, Supp 500 second
          await pushFee({
            receipt_no: 'S1-A-REG', receipt_date: '2026-12-26', roll_no: '259029700001',
            student_name: 'ORDER A STUDENT', fee_head: 'Exam Fee', fee_type: 'Regular', amount: 1000,
          });
          await pushFee({
            receipt_no: 'S1-A-SUPP', receipt_date: '2026-12-26', roll_no: '259029700001',
            student_name: 'ORDER A STUDENT', fee_head: 'UG Supply Fee', fee_type: 'Supplementary', amount: 500,
          });

          // 2. Order B: Supp 500 FIRST, Reg 1000 SECOND (recalculates cleanly!)
          await pushFee({
            receipt_no: 'S1-B-SUPP', receipt_date: '2026-12-26', roll_no: '259029700002',
            student_name: 'ORDER B STUDENT', fee_head: 'UG Supply Fee', fee_type: 'Supplementary', amount: 500,
          });
          const regsBAfterFirst = db
            .prepare('SELECT kind, semester, fee_due, fee_paid, status FROM exam_registrations WHERE notification_id = ? AND student_id = ? ORDER BY kind, semester')
            .all(notifId, 'stu_order_b');
          await pushFee({
            receipt_no: 'S1-B-REG', receipt_date: '2026-12-26', roll_no: '259029700002',
            student_name: 'ORDER B STUDENT', fee_head: 'Exam Fee', fee_type: 'Regular', amount: 1000,
          });

          // 3. Ambiguous Tie C without semester_hint (Rs 500 fits Sem 1 OR Sem 2)
          await pushFee({
            receipt_no: 'S1-C-TIE', receipt_date: '2026-12-26', roll_no: '259029700003',
            student_name: 'AMBIGUOUS TIE C', fee_head: 'UG Supply Fee', fee_type: 'Supplementary', amount: 500,
          });

          // 4. Sem Hint D with semester_hint = 2 (also pays Regular 1000 + other Supp 500? Here let's check allocated semester and needs_confirmation)
          await pushFee({
            receipt_no: 'S1-D-HINT', receipt_date: '2026-12-26', roll_no: '259029700004',
            student_name: 'SEM HINT D', fee_head: 'UG Supply Fee', fee_type: 'Supplementary', amount: 500,
            semester_hint: 2,
          });

          // 5. Mismatch E Rs 400 Supp (FIFO fallback with needs_confirmation = 1)
          await pushFee({
            receipt_no: 'S1-E-MIS', receipt_date: '2026-12-26', roll_no: '259029700005',
            student_name: 'MISMATCH E', fee_head: 'UG Supply Fee', fee_type: 'Supplementary', amount: 400,
          });

          // 6. Cross-type Surplus F: Rs 1500 Exam Fee Regular -> Reg 1000 Paid + 500 surplus -> autoIssue held -> apply-surplus
          await pushFee({
            receipt_no: 'S1-F-COMB', receipt_date: '2026-12-26', roll_no: '259029700006',
            student_name: 'SURPLUS F', fee_head: 'Exam Fee', fee_type: 'Regular', amount: 1500,
          });

          const candPayloadBeforeActions = buildNotificationCandidatesPayload(getExamNotificationById(notifId), { skipAutoSync: true, forceRefresh: true });
          const combA = candPayloadBeforeActions.combined.find((c) => c.studentId === 'stu_order_a');
          const combB = candPayloadBeforeActions.combined.find((c) => c.studentId === 'stu_order_b');
          const combC = candPayloadBeforeActions.combined.find((c) => c.studentId === 'stu_tie_c');
          const combD = candPayloadBeforeActions.combined.find((c) => c.studentId === 'stu_hint_d');
          const combE = candPayloadBeforeActions.combined.find((c) => c.studentId === 'stu_mismatch_e');
          const combF = candPayloadBeforeActions.combined.find((c) => c.studentId === 'stu_surplus_f');

          // Now move Tie C allocation from Sem 1 -> Sem 2 via change-semester, and verify confirmed_at persists across repeat push!
          const tieAlloc = combC.supplementaryComponents.flatMap((sc) => sc.allocatedReceipts || [])[0];
          const sem2CompC = combC.supplementaryComponents.find((sc) => sc.semester === 2);
          if (!sem2CompC || !tieAlloc) {
            const cRegs = db.prepare('SELECT id, kind, semester, fee_due, fee_paid, status FROM exam_registrations WHERE student_id = ?').all('stu_tie_c');
            const cRes = db.prepare('SELECT id, semester, paper_code, status FROM results WHERE student_id = ?').all('stu_tie_c');
            throw new Error('Missing tieAlloc or sem2CompC: ' + JSON.stringify({ combC, cRegs, cRes, arrearsCount: candPayloadBeforeActions.arrears.length, regCount: candPayloadBeforeActions.regular.length }));
          }
          const sem2RegC = sem2CompC.registrationId;
          const changeSemResp = await j('/api/exam-fee-allocations/' + tieAlloc.allocationId + '/change-semester', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targetRegistrationId: sem2RegC, reason: 'Student applied Sem 2 backlog' }),
          });

          // Pay remaining Supp Sem 1 Rs 500 for Tie C -> should stay confirmed & auto-issue ack!
          await pushFee({
            receipt_no: 'S1-C-SEM1', receipt_date: '2026-12-26', roll_no: '259029700003',
            student_name: 'AMBIGUOUS TIE C', fee_head: 'UG Supply Fee', fee_type: 'Supplementary', amount: 500,
            semester_hint: 1,
          });
          // Pay Regular 1000 for Tie C
          await pushFee({
            receipt_no: 'S1-C-REG', receipt_date: '2026-12-26', roll_no: '259029700003',
            student_name: 'AMBIGUOUS TIE C', fee_head: 'Exam Fee', fee_type: 'Regular', amount: 1000,
          });

          // Apply cross-type surplus for F
          const fSugg = combF.crossTypeSurplusSuggestions[0];
          const applySurplusResp = await j('/api/exam-notifications/' + notifId + '/candidates/stu_surplus_f/apply-surplus', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sourceFeeId: fSugg.sourceFeeId,
              targetRegistrationId: fSugg.targetRegistrationId,
              reason: 'Apply combined counter receipt surplus to Supp',
            }),
          });

          // Test repeat push idempotency + confirmed_at preservation on Confirm endpoint for Mismatch E
          const eAlloc = combE.supplementaryComponents.flatMap((sc) => sc.allocatedReceipts || [])[0];
          const confirmEResp = await j('/api/exam-fee-allocations/' + eAlloc.allocationId + '/confirm', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: 'Approved short payment override' }),
          });
          const confirmedAtBeforeRepeat = confirmEResp.body.allocation.confirmedAt;
          // Push same receipt E again -> idempotent & confirmed_at preserved
          await pushFee({
            receipt_no: 'S1-E-MIS', receipt_date: '2026-12-26', roll_no: '259029700005',
            student_name: 'MISMATCH E', fee_head: 'UG Supply Fee', fee_type: 'Supplementary', amount: 400,
          });
          const eAllocRowAfterRepeat = db.prepare('SELECT confirmed_at, needs_confirmation FROM exam_fee_allocations WHERE id = ?').get(eAlloc.allocationId);

          // Test blank-batch manual unlink preservation & manual allocation preservation during recalculate
          // For Student A (who already has Issued ack!), preview-all must list Student A in protectedIssuedAckStudents,
          // and recalculate-allocations must reject with 409 CONFLICT because ack is active!
          const previewAllResp = await j('/api/exam-notifications/reconcile-preview-all');
          const recalcProtectedResp = await j('/api/exam-notifications/' + notifId + '/candidates/stu_order_a/recalculate-allocations', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          });

          // For Mismatch E (no Issued ack), seed a blank-batch manual unlink row for a dummy fee and ensure recalculate ignores it!
          db.prepare(\`
            INSERT INTO exam_fees (
              id, receipt_id, receipt_no, receipt_date, academic_year, fee_head, fee_type, amount,
              payment_mode, payment_ref, counter, roll_no, student_name, father_name, course, batch,
              fee_student_id, matched_student_id, matched, source, capture, synced_at, created_at, updated_at
            ) VALUES ('fee_unlinked_blank', 'fee_unlinked_blank', 'S1-E-BLK', '2026-12-26', '2026-27', 'UG Supply Fee', 'Supplementary', 100,
                      'Cash', '', 'C1', '259029700005', 'MISMATCH E', '', 'LL.B. (3-Year)', '2025-28',
                      '', 'stu_mismatch_e', 1, 'fee-counter', 'live', ?, ?, ?)
          \`).run(nowIso, nowIso, nowIso);
          const eSuppRegId = combE.supplementaryComponents[0].registrationId;
          db.prepare(\`
            INSERT INTO exam_fee_allocations (
              id, exam_fee_id, registration_id, notification_id, student_id, kind, semester,
              allocated_amount, match_mode, allocated_by, notes, status, cleanup_batch_id, created_at, updated_at
            ) VALUES ('alloc_blank_unlink', 'fee_unlinked_blank', ?, ?, 'stu_mismatch_e', 'Supplementary', 1,
                      100, 'manual', 'exam_admin', 'Unlinked by staff', 'unlinked', '', ?, ?)
          \`).run(eSuppRegId, notifId, nowIso, nowIso);

          await j('/api/exam-notifications/' + notifId + '/candidates/stu_mismatch_e/recalculate-allocations', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          });
          const blankUnlinkStillUnlinked = db.prepare('SELECT status, cleanup_batch_id FROM exam_fee_allocations WHERE id = ?').get('alloc_blank_unlink');
          const activeAllocsAfterRecalcForBlankFee = db.prepare("SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE exam_fee_id = 'fee_unlinked_blank' AND status = 'active'").get().cnt;

          const finalPayload = buildNotificationCandidatesPayload(getExamNotificationById(notifId), { skipAutoSync: true, forceRefresh: true });
          const finalC = finalPayload.combined.find((c) => c.studentId === 'stu_tie_c');
          const finalF = finalPayload.combined.find((c) => c.studentId === 'stu_surplus_f');
          const dSuppAlloc = combD.supplementaryComponents.find((sc) => sc.allocatedReceipts && sc.allocatedReceipts.length > 0);

          console.log(JSON.stringify({
            combAStatus: combA.overallStatus,
            combAAck: combA.acknowledgement?.acknowledgementNo || null,
            combAAckBy: combA.acknowledgement?.issuedBy || null,
            combBStatus: combB.overallStatus,
            combBAck: combB.acknowledgement?.acknowledgementNo || null,
            regsBAfterFirst,
            combCNeedsConfBefore: combC.hasAllocationConfirmationNeeded,
            combCAutoBlockedBefore: combC.autoIssueBlockedReason,
            changeSemStatus: changeSemResp.status,
            finalCStatus: finalC.overallStatus,
            finalCAck: finalC.acknowledgement?.acknowledgementNo || null,
            dAllocatedSem: dSuppAlloc?.semester || null,
            dNeedsConf: dSuppAlloc?.allocatedReceipts?.[0]?.needsConfirmation || false,
            combENeedsConfBefore: combE.hasAllocationConfirmationNeeded,
            combEReasonBefore: combE.supplementaryComponents[0].allocatedReceipts?.[0]?.confirmationReason || '',
            confirmedAtBeforeRepeat,
            confirmedAtAfterRepeat: eAllocRowAfterRepeat.confirmed_at,
            needsConfAfterRepeat: eAllocRowAfterRepeat.needs_confirmation,
            combFSurplusBefore: combF.crossTypeSurplusSuggestions,
            combFBlockedBefore: combF.autoIssueBlockedReason,
            applySurplusStatus: applySurplusResp.status,
            finalFStatus: finalF.overallStatus,
            finalFAck: finalF.acknowledgement?.acknowledgementNo || null,
            previewAllProtectedIds: (previewAllResp.body.preview.protectedIssuedAckStudents || []).map((x) => x.studentId),
            recalcProtectedStatus: recalcProtectedResp.status,
            blankUnlinkStillUnlinked,
            activeAllocsAfterRecalcForBlankFee,
          }));
        } catch (err) {
          console.error(err);
          process.exit(1);
        } finally {
          srv.close();
        }
      });
    `,
    );

    assert.equal(res.combAStatus, 'Acknowledged');
    assert.ok(res.combAAck);
    assert.equal(res.combAAckBy, 'auto');

    // Arrival order B: Supp Rs 500 did NOT leak into Regular Sem 3 even when arriving BEFORE Regular receipt!
    const bRegAfterFirst = res.regsBAfterFirst.find((r: any) => r.kind === 'Regular');
    const bSuppAfterFirst = res.regsBAfterFirst.find((r: any) => r.kind === 'Supplementary');
    assert.equal(bRegAfterFirst.fee_paid, 0);
    assert.equal(bSuppAfterFirst.fee_paid, 500);
    assert.equal(bSuppAfterFirst.status, 'Paid');
    assert.equal(res.combBStatus, 'Acknowledged');
    assert.ok(res.combBAck);

    // Ambiguous tie C held back until resolved, then auto-issued
    assert.equal(res.combCNeedsConfBefore, true);
    assert.ok(res.combCAutoBlockedBefore);
    assert.equal(res.changeSemStatus, 200);
    assert.equal(res.finalCStatus, 'Acknowledged');
    assert.ok(res.finalCAck);

    // semester_hint = 2 resolved unambiguously
    assert.equal(res.dAllocatedSem, 2);
    assert.equal(res.dNeedsConf, false);

    // Mismatch FIFO fallback + needs_confirmation + confirmed_at preserved on repeat push
    assert.equal(res.combENeedsConfBefore, true);
    assert.ok(res.combEReasonBefore.includes('Amount does not match any combination of dues'));
    assert.ok(res.confirmedAtBeforeRepeat);
    assert.equal(res.confirmedAtAfterRepeat, res.confirmedAtBeforeRepeat);
    assert.equal(res.needsConfAfterRepeat, 0);

    // Cross-type surplus suggestion + Apply -> auto-issued
    assert.equal(res.combFSurplusBefore.length, 1);
    assert.equal(res.combFBlockedBefore, 'Cross-type surplus suggestion awaits confirmation');
    assert.equal(res.applySurplusStatus, 201);
    assert.equal(res.finalFStatus, 'Acknowledged');
    assert.ok(res.finalFAck);

    // Protected Issued acks & blank-batch manual unlinks preserved
    assert.ok(res.previewAllProtectedIds.includes('stu_order_a'));
    assert.equal(res.recalcProtectedStatus, 409);
    assert.equal(res.blankUnlinkStillUnlinked.status, 'unlinked');
    assert.equal(res.blankUnlinkStillUnlinked.cleanup_batch_id, '');
    assert.equal(res.activeAllocsAfterRecalcForBlankFee, 0);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Stage 1 Auto-Issuecutoff & Hold Rules + Counter Status/Print/Issue + Startup Migration Idempotency', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-stage1-autoack-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    const res = runProbe(
      dbFile,
      `
      ${SHARED_PROBE_PREAMBLE}

      const srv = app.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const j = async (url, opts) => {
          const r = await fetch(base + url, opts);
          const text = await r.text();
          let body = text;
          try { body = JSON.parse(text); } catch {}
          return { status: r.status, headers: Object.fromEntries(r.headers.entries()), body };
        };

        try {
          db.prepare(\`
            INSERT INTO batch_semester_progress (
              id, programme, course_key, batch, current_semester, additional_semesters_json,
              highest_result_semester, confirmed, history_json, updated_by, updated_at
            ) VALUES ('bp_llb_25', 'LL.B. (3-Year)', 'LLB', '2025-28', 3, '[]', 2, 1, '[]', 'admin', ?)
          \`).run(nowIso);

          insertLlbStudent({ id: 'stu_backlog', regNo: '259029700011', fullName: 'BACKLOG STUDENT' });
          insertLlbStudent({ id: 'stu_voided', regNo: '259029700012', fullName: 'VOIDED STUDENT' });
          insertLlbStudent({ id: 'stu_auto', regNo: '259029700013', fullName: 'AUTO COUNTER STUDENT' });
          insertLlbStudent({ id: 'stu_off_ready', regNo: '259029700014', fullName: 'OFF READY STUDENT' });

          const createNotif = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'AKNU/2026/AUTOACK',
              title: 'LL.B Auto-Ack Test Notification',
              sessionLabel: 'Dec 2026',
              semestersByProgramme: { LLB: [3], BALLB: [] },
              status: 'open',
              applyFrom: '2026-12-20',
              startDate: '2026-12-20',
              lastDateNoFine: '2027-01-10',
              lastDateWithFine: '2027-01-20',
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

          const pushFee = (item) => j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({ source: 'fee-counter', capture: 'live', items: [item] }),
          });

          // 1. Toggle autoIssueAckWhenPaid OFF first
          await updateAutomationSettings({
            prefs: { autoIssueAckWhenPaid: false },
            actorUsername: 'exam_admin',
          });

          // Push fee for stu_off_ready while OFF -> Paid, NOT auto-issued, Ready to Issue
          await pushFee({
            receipt_no: 'OFF-1', receipt_date: '2026-12-26', roll_no: '259029700014',
            student_name: 'OFF READY STUDENT', fee_head: 'Exam Fee', fee_type: 'Regular', amount: 1000,
          });

          // Push fee for stu_voided while OFF, issue manually then VOID it!
          await pushFee({
            receipt_no: 'VOID-1', receipt_date: '2026-12-26', roll_no: '259029700012',
            student_name: 'VOIDED STUDENT', fee_head: 'Exam Fee', fee_type: 'Regular', amount: 1000,
          });
          const issueVoidTarget = await j('/api/exam-notifications/' + notifId + '/acknowledgements/issue', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ studentId: 'stu_voided', reason: 'Issued then voided' }),
          });
          await j('/api/exam-notifications/' + notifId + '/acknowledgements/' + issueVoidTarget.body.acknowledgement.id + '/void', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: 'Wrong amount test', reissue: false }),
          });

          // Also push fee for stu_backlog while OFF with older timestamp so when toggled ON it is pre-cutoff backlog
          await pushFee({
            receipt_no: 'BKL-1', receipt_date: '2026-12-26', roll_no: '259029700011',
            student_name: 'BACKLOG STUDENT', fee_head: 'Exam Fee', fee_type: 'Regular', amount: 1000,
          });

          // While OFF, POST /api/exams/acknowledgement/issue returns 403 because COUNTER_CAN_ISSUE_ACK=false
          const counterIssueForbidden = await j('/api/exams/acknowledgement/issue', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({ roll_no: '259029700014', notification_id: notifId }),
          });

          // Wait briefly and turn autoIssueAckWhenPaid back ON (resets autoIssueAckEnabledSince!)
          await new Promise((r) => setTimeout(r, 25));
          const updatedSettings = await updateAutomationSettings({
            prefs: { autoIssueAckWhenPaid: true },
            actorUsername: 'exam_admin',
          });
          const enabledSince = updatedSettings.prefs.autoIssueAckEnabledSince;

          // Make stu_backlog receipt timestamp strictly before enabledSince for deterministic cutoff check
          db.prepare("UPDATE exam_fees SET received_at = '2025-01-01T00:00:00.000Z', synced_at = '2025-01-01T00:00:00.000Z', created_at = '2025-01-01T00:00:00.000Z' WHERE receipt_no IN ('BKL-1', 'OFF-1')").run();

          // Now push fee for stu_auto AFTER autoIssueAckEnabledSince -> auto-issues immediately!
          await new Promise((r) => setTimeout(r, 25));
          await pushFee({
            receipt_no: 'AUTO-1', receipt_date: '2026-12-26', roll_no: '259029700013',
            student_name: 'AUTO COUNTER STUDENT', fee_head: 'Exam Fee', fee_type: 'Regular', amount: 1000,
          });

          // Ready preview must include stu_backlog and stu_off_ready, MUST NOT include stu_voided or stu_auto!
          const readyPrevResp = await j('/api/exam-notifications/' + notifId + '/acknowledgements/ready-preview');

          // Batch issue WITHOUT confirm:true must fail with 400
          const issueReadyNoConfirm = await j('/api/exam-notifications/' + notifId + '/acknowledgements/issue-ready', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          });

          // Batch issue WITH confirm:true succeeds
          const issueReadyOk = await j('/api/exam-notifications/' + notifId + '/acknowledgements/issue-ready', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ confirm: true, reason: 'Approve backlog' }),
          });

          // Counter endpoints for stu_auto (GET status & GET print)
          const counterStatus = await j('/api/exams/acknowledgement/status?roll_no=259029700013', {
            headers: { 'X-API-Key': 'test-secret-key' },
          });
          const counterPrint = await j('/api/exams/acknowledgement/print?roll_no=259029700013', {
            headers: { 'X-API-Key': 'test-secret-key' },
          });

          // Voided student MUST still have autoIssueBlockedReason and NO active ack even after batch issue-ready
          const payloadAfter = buildNotificationCandidatesPayload(getExamNotificationById(notifId), { skipAutoSync: true, forceRefresh: true });
          const combVoidedAfter = payloadAfter.combined.find((c) => c.studentId === 'stu_voided');
          const combAutoAfter = payloadAfter.combined.find((c) => c.studentId === 'stu_auto');

          console.log(JSON.stringify({
            enabledSince,
            counterIssueForbiddenStatus: counterIssueForbidden.status,
            readyIds: readyPrevResp.body.preview.items.map((x) => x.studentId).sort(),
            issueReadyNoConfirmStatus: issueReadyNoConfirm.status,
            issueReadyOkStatus: issueReadyOk.status,
            issueReadyIssuedCount: issueReadyOk.body.issuedCount,
            combVoidedAck: combVoidedAfter.acknowledgement,
            combVoidedBlocked: combVoidedAfter.autoIssueBlockedReason,
            combAutoAck: combAutoAfter.acknowledgement?.acknowledgementNo || null,
            counterStatusCode: counterStatus.status,
            counterStatusBody: counterStatus.body,
            counterStatusCacheControl: counterStatus.headers['cache-control'],
            counterPrintCode: counterPrint.status,
            counterPrintCacheControl: counterPrint.headers['cache-control'],
            counterPrintContainsAckNo: typeof counterPrint.body === 'string' && counterPrint.body.includes(combAutoAfter.acknowledgement.acknowledgementNo),
          }));
        } catch (err) {
          console.error(err);
          process.exit(1);
        } finally {
          srv.close();
        }
      });
    `,
      { COUNTER_CAN_ISSUE_ACK: 'false' },
    );

    assert.ok(res.enabledSince);
    assert.equal(res.counterIssueForbiddenStatus, 403);
    assert.deepEqual(res.readyIds, ['stu_backlog', 'stu_off_ready']);
    assert.equal(res.issueReadyNoConfirmStatus, 400);
    assert.equal(res.issueReadyOkStatus, 201);
    assert.equal(res.issueReadyIssuedCount, 2);
    assert.equal(res.combVoidedAck, null);
    assert.equal(res.combVoidedBlocked, 'Previous acknowledgement was voided — use Reissue instead');
    assert.ok(res.combAutoAck);
    assert.equal(res.counterStatusCode, 200);
    assert.equal(res.counterStatusBody.ok, true);
    assert.equal(res.counterStatusBody.status, 'issued');
    assert.equal(res.counterStatusBody.readyToPrint, true);
    assert.equal(res.counterStatusBody.acknowledgement?.acknowledgementNo, res.combAutoAck);
    assert.equal(res.counterStatusCacheControl, 'no-store');
    assert.equal(res.counterPrintCode, 200);
    assert.equal(res.counterPrintCacheControl, 'no-store');
    assert.equal(res.counterPrintContainsAckNo, true);

    // Also test COUNTER_CAN_ISSUE_ACK=true on same DB allows issuing when Ready!
    const resCounterTrue = runProbe(
      dbFile,
      `
      ${SHARED_PROBE_PREAMBLE}
      const srv = app.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const j = async (url, opts) => {
          const r = await fetch(base + url, opts);
          return { status: r.status, body: await r.json() };
        };
        try {
          insertLlbStudent({ id: 'stu_counter_ok', regNo: '259029700015', fullName: 'COUNTER OK' });
          const notifId = db.prepare('SELECT id FROM exam_notifications LIMIT 1').get().id;
          await updateAutomationSettings({
            prefs: { autoIssueAckWhenPaid: false },
            actorUsername: 'exam_admin',
          });
          await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_no: 'CTR-OK-1', receipt_date: '2026-12-26', roll_no: '259029700015',
                student_name: 'COUNTER OK', fee_head: 'Exam Fee', fee_type: 'Regular', amount: 1000,
              }],
            }),
          });
          const resp = await j('/api/exams/acknowledgement/issue', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({ roll_no: '259029700015', notification_id: notifId }),
          });
          console.log(JSON.stringify({ status: resp.status, body: resp.body }));
        } catch (err) {
          console.error(err);
          process.exit(1);
        } finally {
          srv.close();
        }
      });
    `,
      { COUNTER_CAN_ISSUE_ACK: 'true' },
    );

    assert.equal(resCounterTrue.status, 201);
    assert.equal(resCounterTrue.body.ok, true);
    assert.ok(resCounterTrue.body.acknowledgement?.acknowledgementNo);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Counter CORS/PNA preflight headers and receipt_no lookup with state/can_issue/message across status, issue, and print', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-counter-cors-rec-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    const res = runProbe(
      dbFile,
      `
      ${SHARED_PROBE_PREAMBLE}
      import { applyFeeCounterCors } from './server/liveEvents.ts';
      app.options('/api/health', (req, res) => {
        applyFeeCounterCors(req, res);
        res.status(204).end();
      });
      app.get('/api/health', (req, res) => {
        applyFeeCounterCors(req, res);
        res.json({ ok: true });
      });

      const srv = app.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const j = async (url, opts) => {
          const r = await fetch(base + url, opts);
          const text = await r.text();
          let body = text;
          try { body = JSON.parse(text); } catch {}
          return { status: r.status, headers: Object.fromEntries(r.headers.entries()), body };
        };

        try {
          db.prepare(\`
            INSERT OR REPLACE INTO batch_semester_progress (
              id, programme, course_key, batch, current_semester, additional_semesters_json,
              highest_result_semester, confirmed, history_json, updated_by, updated_at
            ) VALUES ('bp_llb_25', 'LL.B. (3-Year)', 'LLB', '2025-28', 3, '[]', 2, 1, '[]', 'admin', ?)
          \`).run(nowIso);

          insertLlbStudent({ id: 'stu_rec_1', regNo: '259029700021', fullName: 'RECEIPT ACK ONE' });
          const createNotif = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'AKNU-REC-01',
              title: 'III Semester Regular Dec 2026',
              sessionLabel: 'Dec 2026',
              semestersByProgramme: { LLB: [3], BALLB: [] },
              status: 'open',
              applyFrom: '2026-12-20',
              startDate: '2026-12-20',
              lastDateNoFine: '2027-01-10',
              lastDateWithFine: '2027-01-20',
              feeSchedule: {
                regularFeePerSemester: 1000,
                supplementaryTier1Fee: 500,
                supplementaryTier2Fee: 750,
                supplementaryTier3PlusFee: 1000,
                supplementarySeminarFlatFee: 1000,
              },
            }),
          });

          const pnaHeaders = {
            Origin: 'https://www.rgil.in',
            'Access-Control-Request-Method': 'GET',
            'Access-Control-Request-Private-Network': 'true',
          };

          const optHealth = await j('/api/health', { method: 'OPTIONS', headers: pnaHeaders });
          const optStatus = await j('/api/exams/acknowledgement/status', { method: 'OPTIONS', headers: pnaHeaders });
          const optIssue = await j('/api/exams/acknowledgement/issue', {
            method: 'OPTIONS',
            headers: { ...pnaHeaders, 'Access-Control-Request-Method': 'POST' },
          });
          const optPrint = await j('/api/exams/acknowledgement/print', { method: 'OPTIONS', headers: pnaHeaders });
          const optElig = await j('/api/exams/eligibility', { method: 'OPTIONS', headers: pnaHeaders });

          // Turn off auto-issue so we observe state === 'ready' && can_issue === true first
          await updateAutomationSettings({
            prefs: { autoIssueAckWhenPaid: false },
            actorUsername: 'exam_admin',
          });

          // Partial payment Rs 600 -> state === 'not_ready'
          await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key', Origin: 'https://www.rgil.in' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_no: 'REC-PARTIAL-1', receipt_date: '2026-12-26', roll_no: '259029700021',
                student_name: 'RECEIPT ACK ONE', fee_head: 'Exam Fee', fee_type: 'Regular', amount: 600,
              }],
            }),
          });

          const statusPartial = await j('/api/exams/acknowledgement/status?receipt_no=REC-PARTIAL-1', {
            headers: { 'X-API-Key': 'test-secret-key', Origin: 'https://www.rgil.in' },
          });

          // Remaining payment Rs 400 -> full fee paid, state === 'ready', can_issue === true
          await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key', Origin: 'https://www.rgil.in' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_no: 'REC-FINAL-2', receipt_date: '2026-12-26', roll_no: '259029700021',
                student_name: 'RECEIPT ACK ONE', fee_head: 'Exam Fee', fee_type: 'Regular', amount: 400,
              }],
            }),
          });

          const statusReady = await j('/api/exams/acknowledgement/status?receipt_no=REC-FINAL-2', {
            headers: { 'X-API-Key': 'test-secret-key', Origin: 'https://www.rgil.in' },
          });

          const issueByRec = await j('/api/exams/acknowledgement/issue', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key', Origin: 'https://www.rgil.in' },
            body: JSON.stringify({ receipt_no: 'REC-FINAL-2' }),
          });

          const statusIssued = await j('/api/exams/acknowledgement/status?receipt_no=REC-FINAL-2', {
            headers: { 'X-API-Key': 'test-secret-key', Origin: 'https://www.rgil.in' },
          });

          const printByRec = await j('/api/exams/acknowledgement/print?receipt_no=REC-FINAL-2', {
            headers: { 'X-API-Key': 'test-secret-key', Origin: 'https://www.rgil.in' },
          });

          const unknownRec = await j('/api/exams/acknowledgement/status?receipt_no=DOES-NOT-EXIST', {
            headers: { 'X-API-Key': 'test-secret-key', Origin: 'https://www.rgil.in' },
          });

          const issuedAckNo = issueByRec.body.acknowledgement?.acknowledgementNo || null;
          console.log(JSON.stringify({
            notifId: createNotif.body.notification?.id || null,
            optHealth,
            optStatus,
            optIssue,
            optPrint,
            optElig,
            statusPartialHeaders: statusPartial.headers,
            statusPartialBody: statusPartial.body,
            statusReadyBody: statusReady.body,
            issueByRecStatus: issueByRec.status,
            issueByRecAckNo: issuedAckNo,
            statusIssuedBody: statusIssued.body,
            printByRecStatus: printByRec.status,
            printContainsAckNo: Boolean(issuedAckNo && typeof printByRec.body === 'string' && printByRec.body.includes(issuedAckNo)),
            printHasRecordsLayout: typeof printByRec.body === 'string' &&
              printByRec.body.includes('RAJIV GANDHI INSTITUTE OF LAW, KAKINADA') &&
              printByRec.body.includes('Examination Fee Receipt') &&
              printByRec.body.includes('Subject (Semester 3, Regular)') &&
              printByRec.body.includes('Amount Paid:') &&
              printByRec.body.includes('Transaction Ref') &&
              printByRec.body.includes('Issued By:') &&
              printByRec.body.includes('data:image/png;base64,'),
            unknownRecBody: unknownRec.body,
          }));
        } catch (err) {
          console.error(err);
          process.exit(1);
        } finally {
          srv.close();
        }
      });
    `,
      { COUNTER_CAN_ISSUE_ACK: 'true' },
    );

    for (const opt of [res.optHealth, res.optStatus, res.optIssue, res.optPrint, res.optElig]) {
      assert.equal(opt.status, 204);
      assert.equal(opt.headers['access-control-allow-origin'], 'https://www.rgil.in');
      assert.equal(opt.headers['access-control-allow-private-network'], 'true');
    }

    assert.equal(res.statusPartialHeaders['access-control-allow-origin'], 'https://www.rgil.in');
    assert.equal(res.statusPartialBody.ok, true);
    assert.equal(res.statusPartialBody.state, 'not_ready');
    assert.equal(res.statusPartialBody.can_issue, false);
    assert.ok(String(res.statusPartialBody.message || '').length > 0);

    assert.equal(res.statusReadyBody.ok, true);
    assert.equal(res.statusReadyBody.state, 'ready');
    assert.equal(res.statusReadyBody.can_issue, true);

    assert.equal(res.issueByRecStatus, 201);
    assert.ok(res.issueByRecAckNo);

    assert.equal(res.statusIssuedBody.state, 'issued');
    assert.equal(res.statusIssuedBody.readyToPrint, true);

    assert.equal(res.printByRecStatus, 200);
    assert.equal(res.printContainsAckNo, true);
    assert.equal(res.printHasRecordsLayout, true);

    assert.equal(res.unknownRecBody.ok, true);
    assert.equal(res.unknownRecBody.state, 'not_found');
    assert.equal(res.unknownRecBody.can_issue, false);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

