import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { formatLiveSyncTime, shouldPollOnFallback } from '../src/utils/liveSync.ts';

const TEST_AADHAAR_KEY = crypto.randomBytes(32).toString('base64');

function runProbeWithLogs(
  dbFile: string,
  probeCode: string,
): { result: Record<string, any> } {
  const wrapped = `
    const capturedWarnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => {
      capturedWarnings.push(args.map(String).join(' '));
      origWarn.apply(console, args);
    };
    ${probeCode}
  `;
  const childOut = execFileSync(
    process.execPath,
    [...process.execArgv, '--input-type=module', '-e', wrapped],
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
  const lines = childOut.trim().split('\n');
  return {
    result: JSON.parse(lines[lines.length - 1]),
  };
}

const SHARED_SETUP = `
  import express from 'express';
  import { db } from './server/db.ts';
  import { listExamFeeRecords, registerExamFeeRoutes } from './server/examFees.ts';
  import {
    buildNotificationCandidatesPayload,
    ensureRegistrationsAndAllocateForStudents,
    getExamNotificationById,
    registerExamNotificationRoutes,
  } from './server/examNotifications.ts';
  import { subscribeExamLiveEvents } from './server/liveEvents.ts';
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

  app.get('/api/exams/live-events', requireAuth, requirePermission('canView'), (_req, res) => {
    subscribeExamLiveEvents(res);
  });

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
`;

test('Live sync utilities format hh:mm:ss and restrict 3s polling fallback to visible offline/reconnecting tabs', () => {
  const sampleMs = new Date(2026, 11, 30, 9, 5, 7).getTime();
  assert.equal(formatLiveSyncTime(sampleMs), '09:05:07');
  assert.equal(formatLiveSyncTime(null), '—');
  assert.equal(formatLiveSyncTime('not-a-date'), '—');

  assert.equal(shouldPollOnFallback({ status: 'live', isVisible: true }), false);
  assert.equal(shouldPollOnFallback({ status: 'live', isVisible: false }), false);
  assert.equal(shouldPollOnFallback({ status: 'offline', isVisible: false }), false);
  assert.equal(shouldPollOnFallback({ status: 'reconnecting', isVisible: false }), false);
  assert.equal(shouldPollOnFallback({ status: 'offline', isVisible: true }), true);
  assert.equal(shouldPollOnFallback({ status: 'reconnecting', isVisible: true }), true);
});

test('Stage 2 Fee Head source of truth, startup migration repair, concurrent overlap locking, and SSE live push stream', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-stage2-feehead-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    // 1. Seed a realistic prior-version DB containing a contradictory historical exam_fees row BEFORE Stage 2 migration
    runProbeWithLogs(
      dbFile,
      `
      import { db } from './server/db.ts';
      db.prepare(\`
        INSERT INTO exam_fees (
          id, receipt_id, fee_head, fee_type, roll_no, student_name,
          receipt_no, receipt_date, amount, synced_at, created_at, updated_at
        ) VALUES ('fee_legacy_bad', 'r_leg_1', 'UG Supply Fee', 'Regular', '259029700010', 'LEGACY STUDENT', 'LEG-001', '2026-12-26', 500, '2026-12-26T01:00:00Z', '2026-12-26T01:00:00Z', '2026-12-26T01:00:00Z')
      \`).run();
      db.exec('ALTER TABLE exam_fees DROP COLUMN fee_type_note;');
      console.log(JSON.stringify({ seeded: true }));
      `,
    );

    const backupDir = path.join(workDir, 'backups');
    const res = runProbeWithLogs(
      dbFile,
      `
      ${SHARED_SETUP}

      const nowIso = '2026-12-26T05:00:00.000Z';
      const legacyRow = db.prepare("SELECT fee_head, fee_type, fee_type_note FROM exam_fees WHERE id = 'fee_legacy_bad'").get();
      const backupFiles = (await import('node:fs')).existsSync(${JSON.stringify(backupDir)})
        ? (await import('node:fs')).readdirSync(${JSON.stringify(backupDir)}).filter((f) => f.includes('pre-stage2-feehead'))
        : [];

      db.prepare(\`
        INSERT INTO batch_semester_progress (
          id, programme, course_key, batch, current_semester, additional_semesters_json,
          highest_result_semester, confirmed, history_json, updated_by, updated_at
        ) VALUES ('bp_llb_25', 'LL.B. (3-Year)', 'LLB', '2025-28', 3, '[]', 2, 1, '[]', 'admin', ?)
      \`).run(nowIso);

      const addStu = (id, regNo, fullName, arrearsCount = 1) => {
        const stuObj = {
          id, regNo, regNoPending: false, admissionNo: 'ADM_' + id,
          fullName, fatherName: 'PARENT', dob: '2004-04-04',
          course: 'LL.B. (3-Year)', batch: '2025-28', status: 'Provisional',
          cgpa: 7.0, percentage: 70, studentClass: '2nd Year',
          semestersEntered: 2, totalSemesters: 6, arrearsCount, aadhaarMasked: '', deleted: false,
        };
        db.prepare(\`
          INSERT INTO students (
            id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_hmac, aadhaar_consent_note,
            course, batch, status, deleted, data_json, owner_id, created_at, updated_at
          ) VALUES (?, ?, ?, '', '', '', '', 'LL.B. (3-Year)', '2025-28', 'Provisional', 0, ?, 'usr_admin', ?, ?)
        \`).run(id, regNo, stuObj.admissionNo, JSON.stringify(stuObj), nowIso, nowIso);
        syncStudentIdentifiers({ studentId: id, regNo, admissionNo: stuObj.admissionNo, source: 'test' });
      };

      const addFail = (id, stuId, regNo, sem, code, subj) => {
        db.prepare(\`
          INSERT INTO results (id, student_id, reg_no, semester, paper_code, status, data_json, owner_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'Fail', ?, 'usr_admin', ?, ?)
        \`).run(
          id, stuId, regNo, sem, code,
          JSON.stringify({
            id, studentId: stuId, regNo, studentName: 'STU',
            course: 'LL.B. (3-Year)', batch: '2025-28', semester: sem,
            session: 'Jul 2026', paperCode: code, subject: subj,
            internalMarks: 10, externalMarks: 20, totalMarks: 30, credits: 6,
            grade: 'F', gradePoint: 0, status: 'Fail', attempts: 1, clearedThrough: 'Not cleared', clearedDate: '',
          }),
          nowIso, nowIso,
        );
      };

      // Student 1: Fee Head Truth tests (wrong fee_type + missing fee_type)
      addStu('stu_fh_1', '259029700071', 'FH TEST STUDENT', 1);
      addFail('res_fh_1', 'stu_fh_1', '259029700071', 1, 'LLB-S1-01', 'Jurisprudence');

      // Student 2: Concurrent overlapping push race test
      addStu('stu_conc_1', '259029700072', 'CONCURRENT SECRET NAME', 0);

      const srv = app.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const j = async (url, opts) => {
          const r = await fetch(base + url, opts);
          return { status: r.status, body: await r.json() };
        };

        try {
          const notifRes = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'AKNU-ST2-01',
              title: 'AKNU Sem 3 Dec 2026 Stage 2',
              sessionLabel: 'Dec 2026',
              semestersByProgramme: { LLB: [3], BALLB: [] },
              extraSupplementaryByProgramme: { LLB: [1], BALLB: [] },
              applyFrom: '2026-12-20',
              lastDateNoFine: '2026-12-31',
              lastDateWithFine: '2027-01-10',
              examStartDate: '2027-02-01',
              status: 'open',
              confirmAutoDetectedSemesters: true,
              feeSchedule: {
                regularFeePerSemester: 1000,
                supplementaryTier1Fee: 500,
                supplementaryTier2Fee: 900,
                supplementaryTier3PlusFee: 1200,
                supplementarySeminarFlatFee: 1000,
              },
            }),
          });
          const notifId = notifRes.body.notification.id;

          // Connect to SSE stream BEFORE pushing
          const sseCtrl = new AbortController();
          const sseResp = await fetch(base + '/api/exams/live-events', { signal: sseCtrl.signal });
          const reader = sseResp.body.getReader();
          const decoder = new TextDecoder();
          let sseBuffer = '';
          const readUntil = async (needle, timeoutMs = 2000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
              if (sseBuffer.includes(needle)) return sseBuffer;
              const chunk = await Promise.race([
                reader.read(),
                new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 200)),
              ]);
              if (chunk && chunk.value) {
                sseBuffer += decoder.decode(chunk.value, { stream: true });
              }
            }
            return sseBuffer;
          };
          await readUntil('event: connected');

          // A. Push UG Supply Fee with WRONG fee_type "Regular" -> MUST override to Supplementary, note recorded, NEVER pays Regular component!
          const pushWrong = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({
              source: 'counter',
              capture: 'live',
              items: [{
                receipt_id: 'rc_fh_wrong',
                receipt_no: 'RC-FH-001',
                receipt_date: '2026-12-26',
                roll_no: '259029700071',
                student_name: 'FH TEST STUDENT',
                fee_head: 'UG Supply Fee',
                fee_type: 'Regular',
                amount: 500,
              }],
            }),
          });

          const sseAfterPush = await readUntil('event: exam_update');
          sseCtrl.abort();

          // Check candidate breakdown right after Push A (before Regular receipt arrives!)
          const candFhAfterWrong = buildNotificationCandidatesPayload(getExamNotificationById(notifId), { skipAutoSync: true });
          const stuFhAfterWrong = candFhAfterWrong.combined.find((c) => c.studentId === 'stu_fh_1');

          // B. Push Exam Fee with MISSING fee_type -> MUST default silently to Regular
          const pushMissing = await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
            body: JSON.stringify({
              source: 'counter',
              capture: 'live',
              items: [{
                receipt_id: 'rc_fh_missing',
                receipt_no: 'RC-FH-002',
                receipt_date: '2026-12-26',
                roll_no: '259029700071',
                student_name: 'FH TEST STUDENT',
                fee_head: 'UG Exam Fee',
                fee_type: '',
                amount: 1000,
              }],
            }),
          });

          // Check candidate breakdown right after Push B
          const storedWrongRow = db.prepare("SELECT fee_type, fee_type_note FROM exam_fees WHERE receipt_id = 'rc_fh_wrong'").get();
          const storedMissingRow = db.prepare("SELECT fee_type, fee_type_note FROM exam_fees WHERE receipt_id = 'rc_fh_missing'").get();

          const candFhAfter = buildNotificationCandidatesPayload(getExamNotificationById(notifId), { skipAutoSync: true });
          const stuFh = candFhAfter.combined.find((c) => c.studentId === 'stu_fh_1');

          // C. Concurrent overlapping pushes for stu_conc_1 completing Rs 1000 (Rs 600 + Rs 400 simultaneously)
          const [concA, concB] = await Promise.all([
            j('/api/exam-fees', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
              body: JSON.stringify({
                source: 'counter',
                capture: 'live',
                items: [{
                  receipt_id: 'rc_conc_a',
                  receipt_no: 'RC-CONC-1',
                  receipt_date: '2026-12-26',
                  roll_no: '259029700072',
                  student_name: 'CONCURRENT SECRET NAME',
                  fee_head: 'Exam Fee',
                  fee_type: 'Regular',
                  amount: 600,
                }],
              }),
            }),
            j('/api/exam-fees', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
              body: JSON.stringify({
                source: 'counter',
                capture: 'live',
                items: [{
                  receipt_id: 'rc_conc_b',
                  receipt_no: 'RC-CONC-2',
                  receipt_date: '2026-12-26',
                  roll_no: '259029700072',
                  student_name: 'CONCURRENT SECRET NAME',
                  fee_head: 'Exam Fee',
                  fee_type: 'Regular',
                  amount: 400,
                }],
              }),
            }),
          ]);

          const issuedAcks = db.prepare(
            "SELECT id, acknowledgement_no, status FROM exam_acknowledgements WHERE notification_id = ? AND student_id = 'stu_conc_1' AND status = 'Issued'"
          ).all(notifId);

          const ackStatusConc = await j('/api/exams/acknowledgement/status?roll_no=259029700072&notification_id=' + encodeURIComponent(notifId), {
            headers: { 'X-API-Key': 'test-secret-key' },
          });
          const eligConc = await j('/api/exams/eligibility?roll_no=259029700072&notification_id=' + encodeURIComponent(notifId), {
            headers: { 'X-API-Key': 'test-secret-key' },
          });
          const diagResp = await j('/api/exam-fees/diagnostics');

          console.log(JSON.stringify({
            legacyRow,
            hasPreStage2Backup: backupFiles.length > 0,
            pushWrong: pushWrong.body,
            pushMissing: pushMissing.body,
            storedWrongRow,
            storedMissingRow,
            stuFhAfterWrong,
            stuFh,
            concAStatus: concA.status,
            concBStatus: concB.status,
            issuedAckCount: issuedAcks.length,
            issuedAckNo: issuedAcks[0]?.acknowledgement_no || '',
            ackStatusConc: ackStatusConc.body,
            eligConcPaid: eligConc.body?.regular?.paidFee,
            diag: diagResp.body,
            sseBuffer,
            warningsLog: capturedWarnings.join('\\n'),
          }));
        } finally {
          srv.close();
        }
      });
      `,
    ).result;

    // Legacy migration assertions
    assert.equal(res.legacyRow.fee_type, 'Supplementary');
    assert.match(String(res.legacyRow.fee_type_note), /corrected from "Regular" to "Supplementary" based on fee head "UG Supply Fee"/i);
    assert.equal(res.hasPreStage2Backup, true);
    assert.match(String(res.warningsLog), /\[exam-fees\] push .*processing_ms=/);
    assert.equal(String(res.warningsLog).includes('FH TEST STUDENT'), false, 'Logs must not include student names');
    assert.equal(String(res.warningsLog).includes('CONCURRENT SECRET NAME'), false, 'Logs must not include student names');

    // Fee head override + missing fee_type assertions
    assert.equal(res.pushWrong.feeTypeOverriddenCount, 1);
    assert.equal(typeof res.pushWrong.processing_ms, 'number');
    assert.equal(res.pushWrong.results[0].status, 'linked');
    assert.match(String(res.pushWrong.results[0].fee_type_note), /Fee type overridden from "Regular" to "Supplementary" based on fee head "UG Supply Fee"/i);
    assert.equal(res.storedWrongRow.fee_type, 'Supplementary');

    assert.equal(res.pushMissing.feeTypeOverriddenCount, 0);
    assert.equal(res.storedMissingRow.fee_type, 'Regular');
    assert.equal(res.storedMissingRow.fee_type_note, '');

    // Ensure UG Supply Fee never paid Regular (0 paid on Regular after Push A); Exam Fee paid Regular and auto-issued!
    assert.equal(res.stuFhAfterWrong.regularComponents[0].feePaid, 0);
    assert.equal(res.stuFhAfterWrong.supplementaryComponents[0].feePaid, 500);
    assert.equal(res.stuFh.regularComponents[0].feePaid, 1000);
    assert.equal(res.stuFh.regularComponents[0].registrationStatus, 'Acknowledged');
    assert.equal(res.stuFh.supplementaryComponents[0].feePaid, 500);
    assert.equal(res.stuFh.supplementaryComponents[0].registrationStatus, 'Acknowledged');

    // Concurrent pushes: single Issued ack, immediate read-your-writes across status & eligibility
    assert.equal(res.concAStatus, 200);
    assert.equal(res.concBStatus, 200);
    assert.equal(res.issuedAckCount, 1);
    assert.ok(String(res.issuedAckNo).length > 0);
    assert.equal(res.ackStatusConc.status, 'issued');
    assert.equal(res.ackStatusConc.readyToPrint, true);
    assert.equal(res.ackStatusConc.acknowledgement?.acknowledgementNo, res.issuedAckNo);
    assert.equal(res.eligConcPaid, 1000);

    // Diagnostics & Zero-PII SSE assertions
    assert.equal(res.diag.ok, true);
    assert.ok(res.diag.sampleCount >= 4);
    assert.ok(typeof res.diag.p95PushMs === 'number');
    assert.match(String(res.sseBuffer), /event: connected/);
    assert.match(String(res.sseBuffer), /event: exam_update/);
    assert.match(String(res.sseBuffer), /"type":"fee_push"/);
    assert.equal(String(res.sseBuffer).includes('FH TEST STUDENT'), false, 'SSE must contain zero PII');
    assert.equal(String(res.sseBuffer).includes('CONCURRENT SECRET NAME'), false, 'SSE must contain zero PII');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Stage 2 800-student performance benchmark: push p95 < 150 ms, single-student reg sync < 60 ms, eligibility < 100 ms, ack status < 50 ms', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-stage2-bench-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    const out = execFileSync(
      process.execPath,
      [
        ...process.execArgv,
        '--input-type=module',
        '-e',
        `
        ${SHARED_SETUP}

        const nowIso = '2026-12-26T05:00:00.000Z';
        db.exec('BEGIN');
        try {
          db.prepare(\`
            INSERT INTO batch_semester_progress (
              id, programme, course_key, batch, current_semester, additional_semesters_json,
              highest_result_semester, confirmed, history_json, updated_by, updated_at
            ) VALUES ('bp_llb_25', 'LL.B. (3-Year)', 'LLB', '2025-28', 3, '[]', 2, 1, '[]', 'admin', ?)
          \`).run(nowIso);

          const insStu = db.prepare(\`
            INSERT INTO students (
              id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_hmac, aadhaar_consent_note,
              course, batch, status, deleted, data_json, owner_id, created_at, updated_at
            ) VALUES (?, ?, ?, '', '', '', '', 'LL.B. (3-Year)', '2025-28', 'Provisional', 0, ?, 'usr_admin', ?, ?)
          \`);
          const insRes = db.prepare(\`
            INSERT INTO results (id, student_id, reg_no, semester, paper_code, status, data_json, owner_id, created_at, updated_at)
            VALUES (?, ?, ?, 1, 'LLB-S1-01', ?, ?, 'usr_admin', ?, ?)
          \`);

          for (let i = 1; i <= 800; i++) {
            const id = 'stu_b_' + String(i).padStart(4, '0');
            const regNo = '2590297' + String(10000 + i).padStart(5, '0');
            const arrearsCount = i % 5 === 0 ? 1 : 0;
            const stuObj = {
              id, regNo, regNoPending: false, admissionNo: 'ADM' + i,
              fullName: 'BENCHMARK STUDENT ' + i, fatherName: 'PARENT ' + i,
              dob: '2004-04-04', course: 'LL.B. (3-Year)', batch: '2025-28', status: 'Provisional',
              cgpa: 7.0, percentage: 70, studentClass: '2nd Year',
              semestersEntered: 2, totalSemesters: 6, arrearsCount, aadhaarMasked: '', deleted: false,
            };
            insStu.run(id, regNo, stuObj.admissionNo, JSON.stringify(stuObj), nowIso, nowIso);
            syncStudentIdentifiers({ studentId: id, regNo, admissionNo: stuObj.admissionNo, source: 'bench' });

            const pStatus = arrearsCount > 0 ? 'Fail' : 'Pass';
            insRes.run('r_' + i + '_1', id, regNo, pStatus, JSON.stringify({
              id: 'r_' + i + '_1', studentId: id, regNo, studentName: stuObj.fullName,
              course: 'LL.B. (3-Year)', batch: '2025-28', semester: 1, session: 'Jul 2026',
              paperCode: 'LLB-S1-01', subject: 'Jurisprudence',
              internalMarks: 20, externalMarks: arrearsCount > 0 ? 15 : 50, totalMarks: arrearsCount > 0 ? 35 : 70,
              credits: 6, grade: arrearsCount > 0 ? 'F' : 'A', gradePoint: arrearsCount > 0 ? 0 : 8,
              status: pStatus, attempts: 1, clearedThrough: arrearsCount > 0 ? 'Not cleared' : 'Regular', clearedDate: '',
            }), nowIso, nowIso);
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }

        const srv = app.listen(0, '127.0.0.1', async () => {
          const base = 'http://127.0.0.1:' + srv.address().port;
          const j = async (url, opts) => {
            const t0 = performance.now();
            const r = await fetch(base + url, opts);
            const dt = performance.now() - t0;
            return { status: r.status, dt, body: await r.json() };
          };
          const percentile = (vals, p) => {
            const sorted = [...vals].sort((a, b) => a - b);
            const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
            return Number(sorted[idx].toFixed(2));
          };
          const avg = (vals) => Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2));

          try {
            const notifRes = await j('/api/exam-notifications', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                reference: 'BENCH-800',
                title: 'AKNU Bench 800 Dec 2026',
                sessionLabel: 'Dec 2026',
                semestersByProgramme: { LLB: [3], BALLB: [] },
                extraSupplementaryByProgramme: { LLB: [1], BALLB: [] },
                applyFrom: '2026-12-20',
                lastDateNoFine: '2026-12-31',
                lastDateWithFine: '2027-01-10',
                examStartDate: '2027-02-01',
                status: 'open',
                confirmAutoDetectedSemesters: true,
                feeSchedule: {
                  regularFeePerSemester: 1000,
                  supplementaryTier1Fee: 500,
                  supplementaryTier2Fee: 900,
                  supplementaryTier3PlusFee: 1200,
                  supplementarySeminarFlatFee: 1000,
                },
              }),
            });
            const notifId = notifRes.body.notification.id;
            const notifObj = getExamNotificationById(notifId);

            // Seed registrations once
            const tSyncStart = performance.now();
            buildNotificationCandidatesPayload(notifObj);
            const initialFullSyncMs = Number((performance.now() - tSyncStart).toFixed(2));

            // Benchmark single-student reg sync (20 students sequentially)
            const singleRegSyncTimes = [];
            for (let k = 1; k <= 20; k++) {
              const sid = 'stu_b_' + String(k).padStart(4, '0');
              const t0 = performance.now();
              ensureRegistrationsAndAllocateForStudents({ studentIds: [sid], actorUsername: 'bench' });
              singleRegSyncTimes.push(performance.now() - t0);
            }

            // Benchmark 25 single-item pushes + 25 eligibility + 25 ack status requests
            const pushTimes = [];
            const eligTimes = [];
            const ackTimes = [];

            for (let k = 1; k <= 25; k++) {
              const regNo = '2590297' + String(10000 + k).padStart(5, '0');
              const pushR = await j('/api/exam-fees', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key' },
                body: JSON.stringify({
                  source: 'counter',
                  capture: 'live',
                  items: [{
                    receipt_id: 'rc_b_' + k,
                    receipt_no: 'RC-B-' + k,
                    receipt_date: '2026-12-26',
                    roll_no: regNo,
                    student_name: 'BENCHMARK STUDENT ' + k,
                    fee_head: 'Exam Fee',
                    fee_type: 'Regular',
                    amount: 1000,
                  }],
                }),
              });
              pushTimes.push(pushR.dt);

              const eligR = await j('/api/exams/eligibility?roll_no=' + regNo + '&notification_id=' + encodeURIComponent(notifId), {
                headers: { 'X-API-Key': 'test-secret-key' },
              });
              eligTimes.push(eligR.dt);

              const ackR = await j('/api/exams/acknowledgement/status?roll_no=' + regNo + '&notification_id=' + encodeURIComponent(notifId), {
                headers: { 'X-API-Key': 'test-secret-key' },
              });
              ackTimes.push(ackR.dt);
            }

            console.log(JSON.stringify({
              AFTER_BENCHMARK: {
                studentCount: 800,
                initialFullSyncMs,
                singleRegSyncAvgMs: avg(singleRegSyncTimes),
                singleRegSyncP95Ms: percentile(singleRegSyncTimes, 0.95),
                pushAvgMs: avg(pushTimes),
                pushP95Ms: percentile(pushTimes, 0.95),
                pushMaxMs: Number(Math.max(...pushTimes).toFixed(2)),
                eligAvgMs: avg(eligTimes),
                eligP95Ms: percentile(eligTimes, 0.95),
                ackAvgMs: avg(ackTimes),
                ackP95Ms: percentile(ackTimes, 0.95),
              },
            }));
          } finally {
            srv.close();
          }
        });
        `,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, DB_PATH: dbFile, AADHAAR_KEY: TEST_AADHAAR_KEY },
        encoding: 'utf8',
      },
    );

    const parsed = JSON.parse(out.trim()) as {
      AFTER_BENCHMARK: {
        studentCount: number;
        initialFullSyncMs: number;
        singleRegSyncAvgMs: number;
        singleRegSyncP95Ms: number;
        pushAvgMs: number;
        pushP95Ms: number;
        pushMaxMs: number;
        eligAvgMs: number;
        eligP95Ms: number;
        ackAvgMs: number;
        ackP95Ms: number;
      };
    };
    const b = parsed.AFTER_BENCHMARK;
    console.log('AFTER_BENCHMARK:', JSON.stringify(b));

    assert.ok(b.pushP95Ms < 150, `Expected POST /api/exam-fees p95 < 150ms, got ${b.pushP95Ms}ms`);
    assert.ok(
      b.singleRegSyncP95Ms < 60,
      `Expected single-student reg sync p95 < 60ms, got ${b.singleRegSyncP95Ms}ms`,
    );
    assert.ok(
      b.eligP95Ms < 100,
      `Expected GET /api/exams/eligibility p95 < 100ms, got ${b.eligP95Ms}ms`,
    );
    assert.ok(
      b.ackP95Ms < 50,
      `Expected GET /api/exams/acknowledgement/status p95 < 50ms, got ${b.ackP95Ms}ms`,
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
