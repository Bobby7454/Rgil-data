import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { PaperResultRecord, StudentRecord } from '../src/types/academic.ts';

function makeStudent(
  id: string,
  regNo: string,
  fullName: string,
  semestersEntered = 1,
): StudentRecord {
  return {
    id,
    regNo,
    admissionNo: `ADM-${regNo}`,
    fullName,
    course: 'LL.B. (3-Year)',
    batch: '2026–29',
    status: 'Provisional',
    cgpa: 7.0,
    percentage: 70,
    studentClass: 'First Class',
    semestersEntered,
    totalSemesters: 6,
    arrearsCount: 0,
    lawcetHallTicket: '',
    lawcetRank: 0,
    admissionCategory: 'Convener',
    scholarship: 'None',
    gender: 'Male',
    dob: '2003-01-10',
    age: 23,
    bloodGroup: 'O+',
    caste: 'OC',
    subCaste: '',
    aadhaarMasked: 'XXXX-XXXX-4321',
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

function makeFailResult(
  id: string,
  studentId: string,
  regNo: string,
  semester: number,
  paperCode: string,
  subject: string,
): PaperResultRecord {
  return {
    id,
    studentId,
    regNo,
    studentName: 'Student',
    course: 'LL.B. (3-Year)',
    semester,
    session: 'Dec 2026',
    paperCode,
    subject,
    internalMarks: 10,
    externalMarks: 18,
    totalMarks: 28,
    credits: 0,
    grade: 'F',
    status: 'Fail',
    clearedThrough: 'Not cleared',
    clearedDate: '',
    attempts: 1,
    ownerId: 'usr_admin',
  };
}

test('Problem 1 & Problem 2: reissued receipt_no auto-supersedes old bill cleanly, tombstones allow new receipt_id, reject unlinks allocs, and closed notifications never absorb open payments', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-reissue-closed-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    const raw = new DatabaseSync(dbFile);
    raw.exec(`
      CREATE TABLE students (
        id TEXT PRIMARY KEY, reg_no TEXT NOT NULL, admission_no TEXT NOT NULL DEFAULT '',
        course TEXT NOT NULL DEFAULT '', batch TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'Regular',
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
    `);
    const now = '2027-01-01T08:00:00.000Z';
    raw.prepare(
      `INSERT INTO batch_semester_progress (id, programme, course_key, batch, current_semester, confirmed, updated_by, updated_at)
       VALUES ('bp_1', 'LL.B. (3-Year)', 'LLB', '2026–29', 1, 1, 'admin', ?)`,
    ).run(now);
    raw.prepare(
      `INSERT INTO batch_semester_progress (id, programme, course_key, batch, current_semester, confirmed, updated_by, updated_at)
       VALUES ('bp_2', 'LL.B. (3-Year)', 'LLB', '2024–27', 3, 1, 'admin', ?)`,
    ).run(now);

    const sA = makeStudent('stu_a', '269029700038', 'STUDENT ALPHA', 1);
    const sB = makeStudent('stu_b', '269029700098', 'STUDENT BETA', 1);
    const sC = makeStudent('stu_c', '269029700099', 'STUDENT GAMMA', 1);
    const sD = makeStudent('stu_d', '249029700050', 'STUDENT DELTA', 3);
    sD.batch = '2024–27';
    for (const s of [sA, sB, sC, sD]) {
      raw.prepare(
        `INSERT INTO students (id, reg_no, admission_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'usr_admin', ?, ?)`,
      ).run(s.id, s.regNo, s.admissionNo, s.course, s.batch, s.status, JSON.stringify(s), now, now);
    }

    const resList: PaperResultRecord[] = [
      makeFailResult('res_c_s1', 'stu_c', '269029700099', 1, 'LLB-S1-01', 'Contract I'),
      makeFailResult('res_d_s3', 'stu_d', '249029700050', 3, 'LLB-S3-01', 'Jurisprudence'),
      makeFailResult('res_d_s1', 'stu_d', '249029700050', 1, 'LLB-S1-01', 'Contract I'),
    ];
    for (const r of resList) {
      raw.prepare(
        `INSERT INTO results (id, student_id, reg_no, semester, paper_code, status, data_json, owner_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'usr_admin', ?, ?)`,
      ).run(r.id, r.studentId, r.regNo, r.semester, r.paperCode, r.status, JSON.stringify(r), now, now);
    }
    raw.close();

    const probeCode = `
      import express from 'express';
      import { db } from './server/db.ts';
      import { updateAutomationSettings } from './server/automationHub.ts';
      import { registerExamFeeRoutes, softDeleteExamFees } from './server/examFees.ts';
      import {
        attachExamFeeToRegistration,
        buildNotificationCandidatesPayload,
        getFeeAllocationTargetsForStudent,
        registerExamNotificationRoutes,
      } from './server/examNotifications.ts';
      import { rejectFeeMatchReview, unlinkFeeMatch } from './server/studentIdentity.ts';

      const app = express();
      app.use(express.json());
      const adminActor = {
        id: 'usr_admin',
        username: 'exam_admin',
        role: 'super_admin',
        permissions: { canView: true, canAdd: true, canEdit: true, canDelete: true },
      };
      const requireAuth = (req, _res, next) => { req.authUser = adminActor; next(); };
      const requirePermission = () => (_req, _res, next) => next();

      registerExamNotificationRoutes({
        app, requireAuth, requirePermission,
        extractClientIp: () => '127.0.0.1',
        verifyExamFeeApiKey: () => ({ ok: true }),
      });
      registerExamFeeRoutes({
        app, requireAuth, requirePermission,
        extractClientIp: () => '127.0.0.1',
        verifyExamFeeApiKey: () => ({ ok: true }),
      });

      const srv = app.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const j = async (url, opts) => {
          const r = await fetch(base + url, opts);
          return { status: r.status, body: await r.json() };
        };
        try {
          updateAutomationSettings({
            prefs: {
              autoIssueAckWhenPaid: true,
              autoIssueAckEnabledSince: '2026-01-01T00:00:00.000Z',
            },
            actorUsername: 'exam_admin',
          });

          // 1. Create a CLOSED notification covering III & V Sem (lastDateWithFine = 2027-01-01)
          const closedCreate = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'AKNU/2026/DEC-S35',
              title: 'AKNU III & V Sem Dec 2026',
              sessionLabel: 'Dec 2026',
              semestersByProgramme: { LLB: [3, 5], BALLB: [] },
              optionalPapersByTarget: { 'LLB:5': 'LLB-S5-05A' },
              confirmOptionalPapers: true,
              status: 'open',
              applyFrom: '2026-12-23',
              startDate: '2026-12-23',
              lastDateNoFine: '2026-12-31',
              lastDateWithFine: '2027-01-01',
              feeSchedule: {
                regularFeePerSemester: 1000,
                supplementaryTier1Fee: 500,
                supplementaryTier2Fee: 750,
                supplementaryTier3PlusFee: 1000,
                supplementarySeminarFlatFee: 1000,
              },
            }),
          });
          if (!closedCreate.body?.notification?.id) {
            throw new Error('closedCreate failed: ' + JSON.stringify(closedCreate));
          }
          const closedNotifId = closedCreate.body.notification.id;
          await j('/api/exam-notifications/' + closedNotifId + '/candidates');
          // Close the Dec 2026 notification
          const closeRes = await j('/api/exam-notifications/' + closedNotifId, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'closed' }),
          });
          if (!closeRes.body?.ok) {
            throw new Error('closeRes failed: ' + JSON.stringify(closeRes));
          }

          // 2. Create a NEW OPEN notification covering I Sem Regular & Backlog (applyFrom = 2027-01-01)
          const openCreate = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'AKNU/2027/FEB-S1',
              title: 'AKNU I & II Sem Feb 2027',
              sessionLabel: 'Feb 2027',
              semestersByProgramme: { LLB: [1, 2], BALLB: [] },
              confirmOptionalPapers: true,
              status: 'open',
              applyFrom: '2027-01-01',
              startDate: '2027-01-01',
              lastDateNoFine: '2027-01-15',
              lastDateWithFine: '2027-01-23',
              feeSchedule: {
                regularFeePerSemester: 1000,
                supplementaryTier1Fee: 500,
                supplementaryTier2Fee: 750,
                supplementaryTier3PlusFee: 1000,
                supplementarySeminarFlatFee: 1000,
              },
            }),
          });
          if (!openCreate.body?.notification?.id) {
            throw new Error('openCreate failed: ' + JSON.stringify(openCreate));
          }
          const openNotifId = openCreate.body.notification.id;
          await j('/api/exam-notifications/' + openNotifId + '/candidates');

          // Inject a stale out-of-scope Sem 3 supplementary row into the OPEN notification for stu_d
          // (simulating edited notification semesters) to ensure fast-path prunes it cleanly
          db.prepare(\`
            INSERT INTO exam_registrations (
              id, notification_id, student_id, roll_no, kind, semester,
              papers_snapshot_json, fee_due, fee_paid, status, created_at, updated_at
            ) VALUES ('reg_stale_d_s3', ?, 'stu_d', '249029700050', 'Supplementary', 3, '[]', 500, 0, 'Eligible', ?, ?)
          \`).run(openNotifId, new Date().toISOString(), new Date().toISOString());

          // Push supplementary payment for stu_d -> MUST ONLY allocate to stu_d Sem 1 in openNotif, never Sem 3 or closedNotif!
          const pushD = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: '20001',
                receipt_no: 'OFF-COUNTER1-270101-050',
                receipt_date: '2027-01-01',
                counter: 'counter1',
                fee_head: 'UG Supply Fee',
                fee_type: 'Supplementary',
                amount: 500,
                payment_mode: 'UPI',
                payment_ref: 'UTR-D-500',
                roll_no: '249029700050',
                student_name: 'STUDENT DELTA',
              }],
            }),
          });
          const closedAllocsAfterPushD = db.prepare(
            "SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE notification_id = ? AND status = 'active'"
          ).get(closedNotifId).cnt;
          const staleRegExistsAfterPushD = db.prepare(
            "SELECT COUNT(*) AS cnt FROM exam_registrations WHERE id = 'reg_stale_d_s3'"
          ).get().cnt;
          const dTargets = getFeeAllocationTargetsForStudent({ studentId: 'stu_d' });

          // --- SCENARIO B: Reissued receipt_no replaces old multi-line Student A bill & recalculates Student A ---
          const pushA = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [
                {
                  receipt_id: '11485',
                  receipt_no: 'OFF-COUNTER1-261231-002',
                  receipt_date: '2027-01-01',
                  counter: 'counter1',
                  fee_head: 'Exam Fee',
                  fee_type: 'Regular',
                  amount: 1000,
                  payment_mode: 'Online',
                  payment_ref: '59878631598',
                  roll_no: '269029700038',
                  student_name: 'STUDENT ALPHA',
                },
                {
                  receipt_id: '11486',
                  receipt_no: 'OFF-COUNTER1-261231-002',
                  receipt_date: '2027-01-01',
                  counter: 'counter1',
                  fee_head: 'UG Supply Fee',
                  fee_type: 'Supplementary',
                  amount: 500,
                  payment_mode: 'Online',
                  payment_ref: '59878631598',
                  roll_no: '269029700038',
                  student_name: 'STUDENT ALPHA',
                },
              ],
            }),
          });
          const candAAfterFirst = buildNotificationCandidatesPayload(openCreate.body.notification, { skipAutoSync: true, forceRefresh: true })
            .combined.find((c) => c.studentId === 'stu_a');

          // Counter deletes Student A's bill on fee site and reissues SAME receipt_no for Student B with new receipt_id 11520 (even reusing payment_ref)
          const pushBReissue = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: '11520',
                receipt_no: 'OFF-COUNTER1-261231-002',
                receipt_date: '2027-01-01',
                counter: 'counter1',
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                payment_mode: 'Online',
                payment_ref: '59878631598',
                roll_no: '269029700098',
                student_name: 'STUDENT BETA',
              }],
            }),
          });
          const oldFeeRowsActive = db.prepare(
            "SELECT COUNT(*) AS cnt FROM exam_fees WHERE receipt_id IN ('11485', '11486') AND deleted_at IS NULL"
          ).get().cnt;
          const oldAllocsActive = db.prepare(
            "SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE student_id = 'stu_a' AND status = 'active'"
          ).get().cnt;
          const oldAckStatuses = db.prepare(
            "SELECT status FROM exam_acknowledgements WHERE student_id = 'stu_a'"
          ).all().map((r) => r.status);
          const candAAfterReissue = buildNotificationCandidatesPayload(openCreate.body.notification, { skipAutoSync: true, forceRefresh: true })
            .combined.find((c) => c.studentId === 'stu_a');
          const candBAfterReissue = buildNotificationCandidatesPayload(openCreate.body.notification, { skipAutoSync: true, forceRefresh: true })
            .combined.find((c) => c.studentId === 'stu_b');

          // Replaying stale old receipt_id 11485 must still be tombstone-blocked
          const replayOld11485 = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'resync',
              items: [{
                receipt_id: '11485',
                receipt_no: 'OFF-COUNTER1-261231-002',
                receipt_date: '2027-01-01',
                counter: 'counter1',
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                payment_mode: 'Online',
                payment_ref: '59878631598',
                roll_no: '269029700038',
                student_name: 'STUDENT ALPHA',
              }],
            }),
          });

          // --- SCENARIO C: Normal multi-line bill pushed in two separate requests for Student C preserves both lines ---
          const pushC1 = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: '12001',
                receipt_no: 'OFF-COUNTER1-270101-010',
                receipt_date: '2027-01-01',
                counter: 'counter1',
                fee_head: 'Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                payment_mode: 'Cash',
                payment_ref: 'CASH-C-1',
                roll_no: '269029700099',
                student_name: 'STUDENT GAMMA',
              }],
            }),
          });
          const pushC2 = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: '12002',
                receipt_no: 'OFF-COUNTER1-270101-010',
                receipt_date: '2027-01-01',
                counter: 'counter1',
                fee_head: 'UG Supply Fee',
                fee_type: 'Supplementary',
                amount: 500,
                payment_mode: 'Cash',
                payment_ref: 'CASH-C-1',
                roll_no: '269029700099',
                student_name: 'STUDENT GAMMA',
              }],
            }),
          });
          const cActiveCount = db.prepare(
            "SELECT COUNT(*) AS cnt FROM exam_fees WHERE receipt_no = 'OFF-COUNTER1-270101-010' AND deleted_at IS NULL"
          ).get().cnt;

          // --- SCENARIO D: Manual soft-delete allows a reissued bill with same receipt_no & NEW receipt_id ---
          await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: '13001',
                receipt_no: 'OFF-DEL-01',
                receipt_date: '2027-01-01',
                counter: 'counter1',
                fee_head: 'UG Supply Fee',
                fee_type: 'Supplementary',
                amount: 500,
                payment_mode: 'UPI',
                payment_ref: 'UTR-DEL-01',
                roll_no: '269029700098',
                student_name: 'STUDENT BETA',
              }],
            }),
          });
          const delRow13001 = db.prepare("SELECT id FROM exam_fees WHERE receipt_id = '13001'").get();
          softDeleteExamFees({
            ids: [delRow13001.id],
            reason: 'Cancelled wrong receipt',
            confirmReceiptNo: 'OFF-DEL-01',
            actor: adminActor,
          });
          const replay13001 = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'resync',
              items: [{
                receipt_id: '13001',
                receipt_no: 'OFF-DEL-01',
                receipt_date: '2027-01-01',
                counter: 'counter1',
                fee_head: 'UG Supply Fee',
                fee_type: 'Supplementary',
                amount: 500,
                payment_mode: 'UPI',
                payment_ref: 'UTR-DEL-01',
                roll_no: '269029700098',
                student_name: 'STUDENT BETA',
              }],
            }),
          });
          const reissue13002 = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: '13002',
                receipt_no: 'OFF-DEL-01',
                receipt_date: '2027-01-01',
                counter: 'counter1',
                fee_head: 'UG Supply Fee',
                fee_type: 'Supplementary',
                amount: 500,
                payment_mode: 'UPI',
                payment_ref: 'UTR-DEL-01',
                roll_no: '269029700098',
                student_name: 'STUDENT BETA',
              }],
            }),
          });

          // --- SCENARIO E: Cross-student manual attach blocked + rejectFeeMatchReview unlinks active allocations ---
          const fee11520 = db.prepare("SELECT id FROM exam_fees WHERE receipt_id = '11520'").get();
          const stuAReg = db.prepare("SELECT id FROM exam_registrations WHERE notification_id = ? AND student_id = 'stu_a' LIMIT 1").get(openNotifId);
          if (!stuAReg) {
            throw new Error('Missing stuAReg in openNotifId');
          }
          let crossAttachError = '';
          try {
            attachExamFeeToRegistration({
              examFeeId: fee11520.id,
              registrationId: stuAReg.id,
              reason: 'Should fail cross student',
              actor: adminActor,
            });
          } catch (err) {
            crossAttachError = err instanceof Error ? err.message : String(err);
          }

          unlinkFeeMatch({
            idOrReviewId: fee11520.id,
            reason: 'Unlink for test',
            actor: adminActor,
          });
          // Re-seed an active allocation + issued ack edge case and call rejectFeeMatchReview to verify complete cleanup
          const stuBReg = db.prepare("SELECT id FROM exam_registrations WHERE notification_id = ? AND student_id = 'stu_b' AND kind = 'Regular' LIMIT 1").get(openNotifId);
          if (!stuBReg) {
            throw new Error('Missing stuBReg. Regs=' + JSON.stringify(db.prepare("SELECT id, student_id, kind, semester, status FROM exam_registrations WHERE notification_id = ?").all(openNotifId)) + ' BP=' + JSON.stringify(db.prepare("SELECT id, course_key, batch, current_semester, confirmed FROM batch_semester_progress").all()) + ' candB=' + JSON.stringify(candBAfterReissue));
          }
          attachExamFeeToRegistration({
            examFeeId: fee11520.id,
            registrationId: stuBReg.id,
            reason: 'Temp attach before review reject',
            actor: adminActor,
          });
          rejectFeeMatchReview({
            reviewId: fee11520.id,
            reason: 'Confirmed wrong student match',
            actor: adminActor,
          });
          const activeAllocsAfterReject = db.prepare(
            "SELECT COUNT(*) AS cnt FROM exam_fee_allocations WHERE exam_fee_id = ? AND status = 'active'"
          ).get(fee11520.id).cnt;

          console.log(JSON.stringify({
            pushD,
            closedAllocsAfterPushD,
            staleRegExistsAfterPushD,
            dTargets,
            pushA,
            candAAfterFirst,
            pushBReissue,
            oldFeeRowsActive,
            oldAllocsActive,
            oldAckStatuses,
            candAAfterReissue,
            candBAfterReissue,
            replayOld11485,
            pushC1,
            pushC2,
            cActiveCount,
            replay13001,
            reissue13002,
            crossAttachError,
            activeAllocsAfterReject,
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
    const lines = out.trim().split('\n');
    const res = JSON.parse(lines[lines.length - 1]);

    // Problem 2 assertions
    assert.equal(res.pushD.status, 200);
    assert.equal(res.closedAllocsAfterPushD, 0, 'Closed notification must NEVER receive allocations from a new push');
    assert.equal(res.staleRegExistsAfterPushD, 0, 'Stale out-of-scope registration row must be pruned on fast-path sync');
    assert.equal(res.dTargets[0].notificationStatus, 'open', 'getFeeAllocationTargetsForStudent must list open targets first');

    // Problem 1 assertions
    assert.equal(res.candAAfterFirst.overallStatus, 'Acknowledged');
    assert.equal(res.pushBReissue.body.autoReplaced, 2, 'Both lines of Student A old bill must be auto-deleted on reissue');
    assert.equal(res.oldFeeRowsActive, 0);
    assert.equal(res.oldAllocsActive, 0);
    assert.deepEqual(res.oldAckStatuses, ['Voided']);
    assert.equal(res.candAAfterReissue.overallStatus, 'Not Paid');
    assert.equal(res.candBAfterReissue.overallStatus, 'Acknowledged');
    assert.equal(res.replayOld11485.body.tombstoneIgnored, 1);

    // Multi-line sibling preservation
    assert.equal(res.pushC2.body.autoReplaced, 0);
    assert.equal(res.cActiveCount, 2);

    // Manual delete blocks old receipt_id, allows new receipt_id on same receipt_no
    assert.equal(res.replay13001.body.tombstoneIgnored, 1);
    assert.equal(res.reissue13002.body.upserted, 1);
    assert.equal(res.reissue13002.body.tombstoneIgnored, 0);

    // Cross-student guard + reject cleanup
    assert.match(res.crossAttachError, /different student/i);
    assert.equal(res.activeAllocsAfterReject, 0);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('ExamFeesView defaults Attach/Move target selector to hide closed notifications unless explicitly opted in', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/views/ExamFeesView.tsx'), 'utf8');
  assert.match(src, /const \[showClosedTargets, setShowClosedTargets\] = useState\(false\);/);
  assert.match(src, /const nonClosedTargets = filteredTargets\.filter\(\(t\) => t\.notificationStatus !== 'closed'\);/);
  assert.match(src, /Show closed notifications/);
});
