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

test('Stage 2 Walk-in Fees, Idempotency, Auto-Rematch, Bulk RegNo Mapping, Acknowledgements, DD Report & Needs Attention', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-aadhaar-s2-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    const probeCode = `
      import crypto from 'node:crypto';
      import express from 'express';
      import { db } from './server/db.ts';
      import { makeVerhoeffAadhaar, maskAadhaar } from './server/aadhaarCrypto.ts';
      import { getAutomationSettings, updateAutomationSettings } from './server/automationHub.ts';
      import { registerExamFeeRoutes, softDeleteExamFees } from './server/examFees.ts';
      import {
        buildNotificationCandidatesPayload,
        buildNotificationDdReport,
        getExamNotificationById,
        issueNotificationAcknowledgement,
        registerExamNotificationRoutes,
        reissueAcknowledgementWithRegNo,
      } from './server/examNotifications.ts';
      import {
        applyRegNoMappings,
        getIdentityNeedsAttentionSummary,
        getStudentIdentifiersMasked,
        importFirstYearStudents,
        listFeeCounterCorrections,
        listRegNoMappingBatches,
        previewRegNoMappings,
        reconcileWaitingAadhaarFeeReviews,
        syncStudentIdentifiers,
        undoRegNoMappingBatch,
      } from './server/studentIdentity.ts';

      const now = '2026-12-26T05:00:00.000Z';
      const todayIso = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
      const oldIso = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
      const oldCreatedIso = new Date(Date.now() - 45 * 86400000).toISOString();

      const aad1 = makeVerhoeffAadhaar('54829173645');
      const aad2 = makeVerhoeffAadhaar('67391824519');
      const aad3 = makeVerhoeffAadhaar('79415263847');
      const aadWait = makeVerhoeffAadhaar('81234567891');
      const aadUnknown = makeVerhoeffAadhaar('91234567892');
      const badAadhaar = aadUnknown.slice(0, 11) + String((Number(aadUnknown[11]) + 1) % 10);

      // Build 1-digit substitution typo of aad1
      const typoSubDigit = String((Number(aad1[4]) + 1) % 10);
      const aad1Typo = aad1.slice(0, 4) + typoSubDigit + aad1.slice(5);

      const insertStu = (opts) => {
        const stuObj = {
          id: opts.id,
          regNo: opts.regNo || '',
          regNoPending: !opts.regNo,
          admissionNo: opts.admissionNo || '',
          fullName: opts.fullName,
          fatherName: opts.fatherName || 'PARENT',
          dob: opts.dob || '2005-06-15',
          course: opts.course || 'LL.B. (3-Year)',
          batch: opts.batch || '2026–29',
          status: 'Provisional',
          cgpa: 0,
          percentage: 0,
          studentClass: '1st Year (Sem 1)',
          semestersEntered: 0,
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
          opts.createdAt || now,
          now,
        );
        syncStudentIdentifiers({
          studentId: opts.id,
          regNo: opts.regNo || '',
          admissionNo: opts.admissionNo || '',
          rawAadhaar: opts.rawAadhaar || '',
          source: 'test_seed',
        });
      };

      // Seed active students
      insertStu({
        id: 'stu_wk_1',
        admissionNo: 'RGIL-2026-011',
        fullName: 'KAVYA SRI LAKSHMI',
        fatherName: 'RAMESH BABU',
        dob: '2005-06-15',
        course: 'LL.B. (3-Year)',
        batch: '2026–29',
        rawAadhaar: aad1,
        createdAt: oldCreatedIso, // > 30 days pending regNo for Needs Attention test
      });
      insertStu({
        id: 'stu_wk_2',
        admissionNo: 'RGIL-2026-012',
        fullName: 'ROHIT SHARMA',
        fatherName: 'MAHESH SHARMA',
        dob: '2005-08-20',
        course: 'LL.B. (3-Year)',
        batch: '2026–29',
        rawAadhaar: aad2,
      });
      insertStu({
        id: 'stu_already_reg',
        regNo: '269029700009',
        admissionNo: 'RGIL-2026-009',
        fullName: 'EXISTING REG STUDENT',
        fatherName: 'PARENT',
        dob: '2004-01-01',
        course: 'LL.B. (3-Year)',
        batch: '2026–29',
        rawAadhaar: aad3,
      });
      // Ambiguous pair with identical Name + Father + DOB
      insertStu({
        id: 'stu_amb_1',
        admissionNo: 'RGIL-2026-021',
        fullName: 'TWIN NAME',
        fatherName: 'SAME FATHER',
        dob: '2005-01-01',
        createdAt: oldCreatedIso,
      });
      insertStu({
        id: 'stu_amb_2',
        admissionNo: 'RGIL-2026-022',
        fullName: 'TWIN NAME',
        fatherName: 'SAME FATHER',
        dob: '2005-01-01',
      });

      const app = express();
      app.use(express.json());
      const adminActor = {
        id: 'usr_admin',
        username: 'admin',
        role: 'admin',
        permissions: { canView: true, canAdd: true, canEdit: true, canDelete: true, canBulkUpload: true },
      };
      const requireAuth = (req, _res, next) => { req.authUser = adminActor; next(); };
      const requirePermission = () => (_req, _res, next) => next();

      registerExamFeeRoutes({
        app,
        requireAuth,
        requirePermission,
        extractClientIp: () => '127.0.0.1',
        verifyExamFeeApiKey: (req) =>
          req.headers['x-api-key'] === 'test-key' ? { ok: true } : { ok: false, status: 401, error: 'bad key' },
      });
      registerExamNotificationRoutes({
        app,
        requireAuth,
        requirePermission,
        extractClientIp: () => '127.0.0.1',
        verifyExamFeeApiKey: () => ({ ok: true }),
      });

      const srv = app.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const postFee = async (items) => {
          const r = await fetch(base + '/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-key' },
            body: JSON.stringify({ capture: 'live', items }),
          });
          return { status: r.status, body: await r.json() };
        };

        try {
          // 1. Walk-in POST /api/exam-fees mixed batch (valid, review, conflict, 1-digit typo, verhoeff-invalid, malformed)
          const batch1 = await postFee([
            // a) Exact walk-in match (>=0.70 name) with empty receipt_id
            {
              receipt_id: '',
              receipt_no: 'WK-100',
              receipt_date: todayIso,
              counter: 'Main',
              payment_mode: 'UPI',
              payment_ref: 'UTR-WK-100',
              academic_year: '2026-27',
              student_name: 'KAVYA SRI LAKSHMI',
              aadhaar_no: aad1,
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
            },
            // b) Partial name match (~0.50-0.69) -> review (courseBatchMatch === null)
            {
              receipt_id: 'WK-101',
              receipt_no: 'WK-101',
              receipt_date: todayIso,
              counter: 'Main',
              payment_mode: 'UPI',
              payment_ref: 'UTR-WK-101',
              academic_year: '2026-27',
              student_name: 'LAKSHMI NARAYANA RAO',
              aadhaar_no: aad1,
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
            },
            // c) Conflict (<0.50 name)
            {
              receipt_id: 'WK-102',
              receipt_no: 'WK-102',
              receipt_date: todayIso,
              counter: 'Main',
              payment_mode: 'UPI',
              payment_ref: 'UTR-WK-102',
              academic_year: '2026-27',
              student_name: 'ZACK COMPLETELY DIFFERENT',
              aadhaar_no: aad1,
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
            },
            // d) 1-digit Aadhaar typo + high name similarity (>=0.90) -> auto_linked_corrected + aadhaar_variant
            {
              receipt_id: 'WK-103',
              receipt_no: 'WK-103',
              receipt_date: todayIso,
              counter: 'Main',
              payment_mode: 'UPI',
              payment_ref: 'UTR-WK-103',
              academic_year: '2026-27',
              student_name: 'KAVYA SRI LAKSHMI',
              aadhaar_no: aad1Typo,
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
            },
            // e) Verhoeff-invalid with no match -> unmatched (NOT invalid!), older than 3 days for Needs Attention
            {
              receipt_id: 'WK-BAD-CHK',
              receipt_no: 'WK-BAD-CHK',
              receipt_date: oldIso,
              counter: 'Main',
              payment_mode: 'Cash',
              payment_ref: '',
              academic_year: '2026-27',
              student_name: 'UNKNOWN PERSON',
              aadhaar_no: badAadhaar,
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
            },
            // f) Malformed item (amount 0) -> invalid without breaking rest of batch
            {
              receipt_id: 'WK-MALFORMED',
              receipt_no: 'WK-MALFORMED',
              receipt_date: todayIso,
              counter: 'Main',
              payment_mode: 'UPI',
              payment_ref: 'UTR-BAD',
              academic_year: '2026-27',
              student_name: 'KAVYA SRI LAKSHMI',
              aadhaar_no: aad1,
              roll_no: '',
              father_name: '',
              course: '',
              batch: '',
              fee_student_id: '0',
              fee_head: 'Exam Fee',
              fee_type: 'Regular',
              amount: 0,
              capture: 'live',
              entry_kind: 'walkin',
            },
          ]);

          const fee100Initial = db.prepare("SELECT id, receipt_id, entry_kind, roll_no, matched, matched_student_id FROM exam_fees WHERE receipt_no = 'WK-100'").get();
          const rev101 = db.prepare("SELECT status, course_batch_match FROM fee_match_reviews WHERE receipt_no = 'WK-101'").get();
          const fee103 = db.prepare("SELECT matched, matched_student_id, roll_no FROM exam_fees WHERE receipt_no = 'WK-103'").get();
          const stu1Variants = getStudentIdentifiersMasked('stu_wk_1');

          // 2. Idempotency & synthetic receipt_id upgrade + tombstone test
          const resendSame = await postFee([
            {
              receipt_id: '',
              receipt_no: 'WK-100',
              receipt_date: todayIso,
              counter: 'Main',
              payment_mode: 'UPI',
              payment_ref: 'UTR-WK-100',
              academic_year: '2026-27',
              student_name: 'KAVYA SRI LAKSHMI',
              aadhaar_no: aad1,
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
            },
          ]);
          const resendUpgrade = await postFee([
            {
              receipt_id: 'REAL-ID-100',
              receipt_no: 'WK-100',
              receipt_date: todayIso,
              counter: 'Main',
              payment_mode: 'UPI',
              payment_ref: 'UTR-WK-100',
              academic_year: '2026-27',
              student_name: 'KAVYA SRI LAKSHMI',
              aadhaar_no: aad1,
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
            },
          ]);
          const wk100RowsAfterUpgrade = db.prepare("SELECT id, receipt_id FROM exam_fees WHERE receipt_no = 'WK-100' AND deleted_at IS NULL").all();

          // Delete WK-100 -> tombstone -> resend must be duplicate_ignored
          softDeleteExamFees({ ids: [wk100RowsAfterUpgrade[0].id], reason: 'Cancelled receipt', actor: adminActor });
          const resendDeleted = await postFee([
            {
              receipt_id: 'REAL-ID-100',
              receipt_no: 'WK-100',
              receipt_date: todayIso,
              counter: 'Main',
              payment_mode: 'UPI',
              payment_ref: 'UTR-WK-100',
              academic_year: '2026-27',
              student_name: 'KAVYA SRI LAKSHMI',
              aadhaar_no: aad1,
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
            },
          ]);

          // 3. Push a waiting walk-in receipt BEFORE student exists -> then upload via first-year import -> auto-links!
          await postFee([
            {
              receipt_id: 'WK-WAIT-200',
              receipt_no: 'WK-WAIT-200',
              receipt_date: todayIso,
              counter: 'Main',
              payment_mode: 'UPI',
              payment_ref: 'UTR-WK-200',
              academic_year: '2026-27',
              student_name: 'PRIYA DARSHINI',
              aadhaar_no: aadWait,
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
            },
          ]);
          const fyRes = importFirstYearStudents({
            rows: [
              {
                rowNumber: 1,
                admission_no: 'RGIL-2026-099',
                name: 'PRIYA DARSHINI',
                father_name: 'KUMAR',
                dob: '2005-03-11',
                gender: 'Female',
                aadhaar: aadWait,
                course: 'LL.B. (3-Year)',
                batch: '2026-29',
              },
            ],
            fileName: 'fy-stage2.xlsx',
            skipInvalidAndDuplicates: true,
            actor: { id: 'usr_admin', username: 'admin', role: 'admin' },
            walkinExactNameThreshold: 0.7,
            walkinConflictNameThreshold: 0.5,
            walkinTypoNameThreshold: 0.9,
          });
          const wk200AfterFy = db.prepare("SELECT matched, matched_student_id FROM exam_fees WHERE receipt_no = 'WK-WAIT-200'").get();

          // Create an exam notification for 2026-29 Sem 1 BEFORE mapping reg_no
          db.prepare(\`
            INSERT INTO batch_semester_progress (id, programme, course_key, batch, current_semester, confirmed, updated_by, updated_at)
            VALUES ('bp_fy_26', 'LL.B. (3-Year)', 'LLB', '2026–29', 1, 1, 'admin', ?)
            ON CONFLICT(course_key, batch) DO UPDATE SET current_semester = 1, confirmed = 1
          \`).run(now);

          const createNotifRaw = await fetch(base + '/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'ANUR-S2',
              title: 'AKNU LLB Sem 1 Dec 2026',
              sessionLabel: 'Dec 2026',
              semestersByProgramme: { LLB: [1], BALLB: [], BBALLB: [] },
              confirmOptionalPapers: true,
              status: 'open',
              applyFrom: oldIso,
              startDate: oldIso,
              lastDateNoFine: todayIso,
              lastDateWithFine: todayIso,
              feeSchedule: {
                regularFeePerSemester: 1000,
                supplementaryTier1Fee: 500,
                supplementaryTier2Fee: 750,
                supplementaryTier3PlusFee: 1000,
                supplementarySeminarFlatFee: 1000,
              },
            }),
          });
          const createNotifText = await createNotifRaw.text();
          if (!createNotifRaw.ok) throw new Error('createNotif ' + createNotifRaw.status + ': ' + createNotifText);
          const createNotifResp = JSON.parse(createNotifText);
          const notifId = createNotifResp.notification.id;

          // Load candidates & reconcile payments, then issue ack for stu_wk_1 BEFORE reg_no mapping
          const candBeforeMap = await (await fetch(base + '/api/exam-notifications/' + notifId + '/candidates?forceSync=1')).json();
          const stu1CandBefore = (candBeforeMap.combined || []).find((c) => c.studentId === 'stu_wk_1');
          const ackBeforeRaw = await fetch(base + '/api/exam-notifications/' + notifId + '/acknowledgements/issue', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ studentId: 'stu_wk_1' }),
          });
          const ackBeforeText = await ackBeforeRaw.text();
          if (!ackBeforeRaw.ok) throw new Error('ackBefore ' + ackBeforeRaw.status + ': ' + ackBeforeText);
          const ackBeforeMap = JSON.parse(ackBeforeText);
          const ackBeforeId = ackBeforeMap.acknowledgement.id;
          const verifyPendingHtml = await (await fetch(base + '/verify?ack=' + encodeURIComponent(ackBeforeMap.acknowledgement.acknowledgementNo))).text();

          // 4. Bulk Register Number Mapping: preview all 6 categories + apply + undo
          const mapRowsAll = [
            // matched (via admission_no)
            { rowNumber: 1, admission_no: 'RGIL-2026-011', register_no: '269029700011' },
            // matched (via aadhaar)
            { rowNumber: 2, aadhaar: aad2, register_no: '269029700012' },
            // already_has_reg_no
            { rowNumber: 3, admission_no: 'RGIL-2026-009', register_no: '269029700050' },
            // ambiguous (matches stu_amb_1 and stu_amb_2)
            { rowNumber: 4, name: 'TWIN NAME', father_name: 'SAME FATHER', dob: '2005-01-01', register_no: '269029700021' },
            // not_found
            { rowNumber: 5, admission_no: 'NO-SUCH-ADM', register_no: '269029700099' },
            // duplicate_reg_no (repeats 269029700055 twice)
            { rowNumber: 6, admission_no: 'RGIL-2026-099', register_no: '269029700055' },
            { rowNumber: 7, admission_no: 'RGIL-2026-021', register_no: '269029700055' },
            // invalid_format
            { rowNumber: 8, admission_no: 'RGIL-2026-022', register_no: 'ABC-NOT-REG' },
          ];
          const mapPreview = previewRegNoMappings(mapRowsAll);

          // Apply mapping for stu_wk_1 & stu_wk_2 (keeping one unresolved row to also verify mappingConflicts alert)
          const mapApply = applyRegNoMappings({
            rows: [
              { rowNumber: 1, admission_no: 'RGIL-2026-011', register_no: '269029700011' },
              { rowNumber: 2, aadhaar: aad2, register_no: '269029700012' },
              { rowNumber: 3, admission_no: 'NO-SUCH-ADM', register_no: '269029700088' },
            ],
            fileName: 'aknu-reg-list.xlsx',
            actor: adminActor,
          });
          const stu1IdsAfterMap = getStudentIdentifiersMasked('stu_wk_1');
          const regTableRollAfterMap = db.prepare("SELECT roll_no FROM exam_registrations WHERE student_id = 'stu_wk_1' LIMIT 1").get();

          // Push receipt after mapping using OLD Aadhaar AND another using NEW Register No -> both resolve to stu_wk_1
          const postAfterMap = await postFee([
            {
              receipt_id: 'WK-POST-AAD',
              receipt_no: 'WK-POST-AAD',
              receipt_date: todayIso,
              counter: 'Main',
              payment_mode: 'UPI',
              payment_ref: 'UTR-POST-1',
              academic_year: '2026-27',
              student_name: 'KAVYA SRI LAKSHMI',
              aadhaar_no: aad1,
              roll_no: '',
              father_name: '',
              course: '',
              batch: '',
              fee_student_id: '0',
              fee_head: 'UG Supply Fee',
              fee_type: 'Supplementary',
              amount: 600,
              capture: 'live',
              entry_kind: 'walkin',
            },
            {
              receipt_id: 'REG-POST-NEW',
              receipt_no: 'REG-POST-NEW',
              receipt_date: todayIso,
              counter: 'Main',
              payment_mode: 'UPI',
              payment_ref: 'UTR-POST-2',
              academic_year: '2026-27',
              roll_no: '269029700011',
              student_name: 'KAVYA SRI LAKSHMI',
              father_name: 'RAMESH BABU',
              course: 'LL.B. (3-Year)',
              batch: '2026–29',
              fee_student_id: '101',
              fee_head: 'UG Exam Fee',
              fee_type: 'Regular',
              amount: 1000,
              capture: 'live',
            },
          ]);
          const feePostAad = db.prepare("SELECT matched_student_id FROM exam_fees WHERE receipt_no = 'WK-POST-AAD'").get();
          const feePostNewReg = db.prepare("SELECT matched_student_id FROM exam_fees WHERE receipt_no = 'REG-POST-NEW'").get();

          // Undo separate single-student batch on stu_wk_2/RGIL-2026-099 to verify undo restores reg_no=NULL
          const undoTestApply = applyRegNoMappings({
            rows: [{ rowNumber: 1, admission_no: 'RGIL-2026-099', register_no: '269029700099' }],
            fileName: 'undo-test.xlsx',
            actor: adminActor,
          });
          const undoTestRes = undoRegNoMappingBatch({
            batchId: undoTestApply.batchId,
            reason: 'Wrong hall ticket file',
            actor: adminActor,
          });
          const fyAfterUndo = db.prepare("SELECT reg_no FROM students WHERE admission_no = 'RGIL-2026-099'").get();

          // 5. Acknowledgements needsRegNoReissue & explicit reissue + DD Report
          const candAfterMap = await (await fetch(base + '/api/exam-notifications/' + notifId + '/candidates')).json();
          const ackAfterMapObj = (candAfterMap.acknowledgements || []).find((a) => a.id === ackBeforeId);
          const stu1CandAfter = (candAfterMap.combined || []).find((c) => c.studentId === 'stu_wk_1');

          // Mandatory reason check via HTTP route
          const emptyReasonResp = await fetch(
            base + '/api/exam-notifications/' + notifId + '/acknowledgements/' + ackBeforeId + '/reissue-with-regno',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ reason: '' }),
            },
          );
          const reissueResp = await fetch(
            base + '/api/exam-notifications/' + notifId + '/acknowledgements/' + ackBeforeId + '/reissue-with-regno',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ reason: 'AKNU issued register number 269029700011' }),
            },
          );
          const reissueJson = await reissueResp.json();
          const ddReportResp = await (await fetch(base + '/api/exam-notifications/' + notifId + '/dd-report')).json();

          // 6. Corrections report + Needs Attention (seed legacy duplicate reg_no row in students) + Automation Settings thresholds
          db.prepare(\`
            INSERT INTO students (
              id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_hmac, aadhaar_consent_note,
              course, batch, status, deleted, data_json, owner_id, created_at, updated_at
            ) VALUES (?, ?, ?, '', '', '', '', 'LL.B. (3-Year)', '2026–29', 'Provisional', 0, ?, 'usr_admin', ?, ?)
          \`).run(
            'stu_dup_reg',
            '269029700009',
            'RGIL-2026-999',
            JSON.stringify({
              id: 'stu_dup_reg',
              regNo: '269029700009',
              admissionNo: 'RGIL-2026-999',
              fullName: 'DUP REG STUDENT',
              fatherName: 'PARENT',
              dob: '2004-01-01',
              course: 'LL.B. (3-Year)',
              batch: '2026–29',
              status: 'Provisional',
              deleted: false,
            }),
            now,
            now,
          );
          const corrResp = await (await fetch(base + '/api/exam-fees/corrections-report')).json();
          const updatedSettings = updateAutomationSettings({
            prefs: {
              walkinExactNameThreshold: 0.75,
              walkinConflictNameThreshold: 0.55,
              walkinTypoNameThreshold: 0.92,
              pendingRegNoMaxDays: 15,
              unmatchedWalkinMaxDays: 2,
            },
            actorUsername: 'admin',
          });
          const needsAttention = getIdentityNeedsAttentionSummary({
            pendingRegNoMaxDays: updatedSettings.prefs.pendingRegNoMaxDays,
            unmatchedWalkinMaxDays: updatedSettings.prefs.unmatchedWalkinMaxDays,
          });

          console.log(JSON.stringify({
            aad1,
            aad1Typo,
            aadUnknown,
            badAadhaar,
            batch1Status: batch1.status,
            batch1Body: batch1.body,
            fee100Initial,
            rev101,
            fee103,
            stu1VariantsBeforeMap: stu1Variants.identifiers.map((i) => i.type),
            resendSameResult: resendSame.body.results?.[0],
            resendUpgradeResult: resendUpgrade.body.results?.[0],
            wk100RowsAfterUpgrade,
            resendDeletedResult: resendDeleted.body.results?.[0],
            fyImportedCount: fyRes.importedCount,
            fyAutoLinkedFees: fyRes.autoLinkedFeesCount,
            wk200AfterFy,
            stu1CandBefore: stu1CandBefore ? { regNoPending: stu1CandBefore.regNoPending, admissionNo: stu1CandBefore.admissionNo } : null,
            verifyPendingHasText: verifyPendingHtml.includes('Register No: pending'),
            mapPreviewCounts: {
              total: mapPreview.totalRows,
              matched: mapPreview.matchedCount,
              alreadyHasRegNo: mapPreview.alreadyHasRegNoCount,
              ambiguous: mapPreview.ambiguousCount,
              notFound: mapPreview.notFoundCount,
              duplicateRegNo: mapPreview.duplicateRegNoCount,
              invalidFormat: mapPreview.invalidFormatCount,
            },
            mapApply: { matchedCount: mapApply.matchedCount, skippedCount: mapApply.skippedCount },
            stu1IdsAfterMapTypes: stu1IdsAfterMap.identifiers.map((i) => i.type),
            regTableRollAfterMap,
            postAfterMapResults: postAfterMap.body.results,
            feePostAad,
            feePostNewReg,
            undoTestRes,
            fyAfterUndo,
            ackAfterMapFlags: ackAfterMapObj ? { needsRegNoReissue: ackAfterMapObj.needsRegNoReissue, currentStudentRegNo: ackAfterMapObj.currentStudentRegNo } : null,
            stu1CandAfterAttn: stu1CandAfter?.needsAttentionReasons || [],
            emptyReasonStatus: emptyReasonResp.status,
            reissueOk: reissueResp.ok,
            reissueStatus: reissueResp.status,
            reissuedRollNo: reissueJson.reissued?.rollNo,
            voidedStatus: reissueJson.voided?.status,
            ddReportOk: ddReportResp.ok,
            ddReport: ddReportResp.report,
            corrItemsCount: (corrResp.items || []).length,
            corrTypes: (corrResp.items || []).map((i) => i.correctionType),
            updatedSettingsPrefs: updatedSettings.prefs,
            needsAttentionCounts: needsAttention.counts,
            needsAttentionThresholds: needsAttention.thresholds,
          }));
        } finally {
          srv.close();
        }
      });
    `;

    const res = runProbe(dbFile, probeCode);

    // 1. Walk-in payload contract + 0.70 / 0.50 / 0.90 thresholds + privacy
    assert.equal(res.batch1Status, 200);
    assert.equal(res.batch1Body.ok, true);
    assert.equal(res.batch1Body.invalid, 1);
    assert.equal(res.batch1Body.upserted, 5);

    const statuses = res.batch1Body.results.map((r: any) => r.status);
    assert.deepEqual(statuses, [
      'linked',
      'review',
      'conflict',
      'auto_linked_corrected',
      'unmatched',
      'invalid',
    ]);

    // Privacy check: zero raw Aadhaar or full names in POST /api/exam-fees results[].reason or exam_fees.roll_no
    const reasonsJoined = res.batch1Body.results.map((r: any) => String(r.reason)).join(' | ');
    assert.ok(!reasonsJoined.includes(res.aad1));
    assert.ok(!reasonsJoined.includes(res.aad1Typo));
    assert.ok(!reasonsJoined.includes(res.badAadhaar));
    assert.ok(!reasonsJoined.includes('KAVYA'));
    assert.ok(String(res.fee100Initial.roll_no).startsWith('XXXX XXXX '));
    assert.equal(res.fee100Initial.entry_kind, 'walkin');
    assert.equal(res.rev101.status, 'pending_review');
    assert.equal(res.rev101.course_batch_match, null);
    assert.equal(res.fee103.matched, 1);
    assert.equal(res.fee103.matched_student_id, 'stu_wk_1');
    assert.ok(res.stu1VariantsBeforeMap.includes('aadhaar_variant'));

    // 2. Idempotency + synthetic receipt_id upgrade + tombstone blocking
    assert.equal(res.resendSameResult.status, 'duplicate_ignored');
    assert.equal(res.resendUpgradeResult.status, 'linked');
    assert.equal(res.wk100RowsAfterUpgrade.length, 1);
    assert.equal(res.wk100RowsAfterUpgrade[0].receipt_id, 'REAL-ID-100');
    assert.equal(res.resendDeletedResult.status, 'duplicate_ignored');

    // 3. Auto-rematch on first-year upload
    assert.equal(res.fyImportedCount, 1);
    assert.equal(res.fyAutoLinkedFees, 1);
    assert.equal(res.wk200AfterFy.matched, 1);

    // 4. Bulk Register Number Mapping: all 6 preview categories + apply + undo
    assert.deepEqual(res.mapPreviewCounts, {
      total: 8,
      matched: 2,
      alreadyHasRegNo: 1,
      ambiguous: 1,
      notFound: 1,
      duplicateRegNo: 2,
      invalidFormat: 1,
    });
    assert.equal(res.mapApply.matchedCount, 2);
    assert.equal(res.mapApply.skippedCount, 1);
    assert.ok(res.stu1IdsAfterMapTypes.includes('register_no'));
    assert.ok(res.stu1IdsAfterMapTypes.includes('admission_no'));
    assert.ok(res.stu1IdsAfterMapTypes.includes('aadhaar'));
    assert.ok(res.stu1IdsAfterMapTypes.includes('aadhaar_variant'));
    assert.equal(res.regTableRollAfterMap.roll_no, '269029700011');
    assert.equal(res.feePostAad.matched_student_id, 'stu_wk_1');
    assert.equal(res.feePostNewReg.matched_student_id, 'stu_wk_1');
    assert.equal(res.undoTestRes.ok, true);
    assert.equal(res.undoTestRes.revertedStudentsCount, 1);
    assert.equal(res.fyAfterUndo.reg_no, null);

    // 5. Acknowledgements & DD Report
    assert.equal(res.stu1CandBefore.regNoPending, true);
    assert.equal(res.stu1CandBefore.admissionNo, 'RGIL-2026-011');
    assert.equal(res.verifyPendingHasText, true);
    assert.equal(res.ackAfterMapFlags.needsRegNoReissue, true);
    assert.equal(res.ackAfterMapFlags.currentStudentRegNo, '269029700011');
    assert.ok(res.stu1CandAfterAttn.includes('Acknowledgement needs Reg No reissue'));
    assert.equal(res.emptyReasonStatus, 400);
    assert.equal(res.reissueOk, true);
    assert.equal(res.reissuedRollNo, '269029700011');
    assert.equal(res.voidedStatus, 'Voided');
    assert.equal(res.ddReportOk, true);
    assert.ok(res.ddReport.summary.totalCandidates >= 3);
    assert.ok(res.ddReport.summary.missingRegNoCandidates >= 1);
    const ddJsonStr = JSON.stringify(res.ddReport);
    assert.ok(!ddJsonStr.includes(res.aad1));
    assert.ok(!ddJsonStr.includes(res.aadUnknown));

    // 6. Corrections report + Needs Attention (all 6 categories populated!) + configurable thresholds
    assert.ok(res.corrItemsCount >= 1);
    assert.ok(res.corrTypes.includes('aadhaar_differs'));
    assert.equal(res.updatedSettingsPrefs.walkinExactNameThreshold, 0.75);
    assert.equal(res.updatedSettingsPrefs.walkinConflictNameThreshold, 0.55);
    assert.equal(res.updatedSettingsPrefs.walkinTypoNameThreshold, 0.92);
    assert.equal(res.needsAttentionThresholds.pendingRegNoMaxDays, 15);
    assert.equal(res.needsAttentionThresholds.unmatchedWalkinMaxDays, 2);
    assert.ok(res.needsAttentionCounts.pendingRegNoOverdue >= 1);
    assert.ok(res.needsAttentionCounts.duplicateRegNos >= 1);
    assert.ok(res.needsAttentionCounts.mappingConflicts >= 1);
    assert.ok(res.needsAttentionCounts.aadhaarConflicts >= 1);
    assert.ok(res.needsAttentionCounts.invalidChecksumNoCandidate >= 1);
    assert.ok(res.needsAttentionCounts.unmatchedWalkinOverdue >= 1);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
