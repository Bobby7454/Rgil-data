import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

test('Stage 1 Aadhaar Identity: exact match, 1-digit typos, conflict/review thresholds, variants, unlink, reveal/delete & masking', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-aadhaar-s1-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    const probeCode = `
      import crypto from 'node:crypto';
      import express from 'express';
      import { db } from './server/db.ts';
      import {
        decryptAadhaar,
        isValidVerhoeffAadhaar,
        makeVerhoeffAadhaar,
        maskAadhaar,
        redactAadhaarInString,
      } from './server/aadhaarCrypto.ts';
      import { registerExamFeeRoutes } from './server/examFees.ts';
      import {
        confirmFeeMatchReview,
        deleteStudentAadhaar,
        getStudentIdentifiersMasked,
        listFeeMatchReviews,
        rejectFeeMatchReview,
        resolveIncomingRollNo,
        revealStudentAadhaar,
        syncStudentIdentifiers,
        unlinkFeeMatch,
      } from './server/studentIdentity.ts';
      import { registerPublicVerifyRoutes } from './server/examNotifications.ts';

      const now = '2026-12-25T05:00:00.000Z';
      const todayIso = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

      // Generate Verhoeff-valid 12-digit Aadhaar numbers that do not collide with AKNU register patterns
      const aadhaar1 = makeVerhoeffAadhaar('54829173645');
      const aadhaar2 = makeVerhoeffAadhaar('67391824519');
      const aadhaar3 = makeVerhoeffAadhaar('79415263847');
      const unknownVerhoeff = makeVerhoeffAadhaar('85296374125');

      const insertStu = (opts) => {
        const stuObj = {
          id: opts.id,
          regNo: opts.regNo || '',
          regNoPending: !opts.regNo,
          admissionNo: opts.admissionNo || '',
          fullName: opts.fullName,
          fatherName: opts.fatherName || 'PARENT',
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
          aadhaarConsentNote: opts.consentNote || '',
          deleted: false,
        };
        db.prepare(\`
          INSERT INTO students (
            id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_hmac, aadhaar_consent_note,
            course, batch, status, deleted, data_json, owner_id, created_at, updated_at
          ) VALUES (?, ?, ?, '', '', '', ?, ?, ?, 'Provisional', 0, ?, 'usr_admin', ?, ?)
        \`).run(
          opts.id,
          opts.regNo ? opts.regNo : null,
          opts.admissionNo || '',
          opts.consentNote || '',
          stuObj.course,
          stuObj.batch,
          JSON.stringify(stuObj),
          now,
          now,
        );
        syncStudentIdentifiers({
          studentId: opts.id,
          regNo: opts.regNo || '',
          admissionNo: opts.admissionNo || '',
          rawAadhaar: opts.rawAadhaar || '',
          aadhaarConsentNote: opts.consentNote || '',
          source: 'test_seed',
        });
      };

      // Student 1: First-year pending regNo with Aadhaar 1
      insertStu({
        id: 'stu_fy_1',
        admissionNo: 'RGIL-2026-001',
        fullName: 'KAVYA SRI LAKSHMI',
        fatherName: 'RAMESH BABU',
        course: 'LL.B. (3-Year)',
        batch: '2026–29',
        rawAadhaar: aadhaar1,
        consentNote: 'Admission form Aadhaar consent',
      });

      // Student 2: Existing student WITH university register number
      insertStu({
        id: 'stu_reg_2',
        regNo: '249029700098',
        admissionNo: 'RGIL-2024-098',
        fullName: 'ARJUN VARMA',
        fatherName: 'SURESH VARMA',
        course: 'LL.B. (3-Year)',
        batch: '2024–27',
        rawAadhaar: aadhaar2,
      });

      // Student 3 & 4: Two students with same first name for name-only / multiple-candidate checks
      insertStu({
        id: 'stu_fy_3',
        admissionNo: 'RGIL-2026-003',
        fullName: 'PRIYA SHARMA',
        fatherName: 'ANIL SHARMA',
        course: 'LL.B. (3-Year)',
        batch: '2026–29',
        rawAadhaar: aadhaar3,
      });
      insertStu({
        id: 'stu_fy_4',
        admissionNo: 'RGIL-2026-004',
        fullName: 'PRIYA SHARMA',
        fatherName: 'VIJAY SHARMA',
        course: 'LL.B. (3-Year)',
        batch: '2026–29',
      });

      // Construct 4 kinds of 1-digit typos of aadhaar1:
      // a) 1-digit substitution
      const typoSub = String((Number(aadhaar1[3]) + 1) % 10);
      const typo12Sub = aadhaar1.slice(0, 3) + typoSub + aadhaar1.slice(4);
      // b) adjacent transposition (find first pair of distinct adjacent digits)
      let transIdx = 0;
      for (let i = 0; i < 11; i++) {
        if (aadhaar1[i] !== aadhaar1[i + 1]) {
          transIdx = i;
          break;
        }
      }
      const typo12Trans =
        aadhaar1.slice(0, transIdx) +
        aadhaar1[transIdx + 1] +
        aadhaar1[transIdx] +
        aadhaar1.slice(transIdx + 2);
      // c) 1 extra digit inserted -> 13 digits (deleted during recovery)
      const typo13Extra = aadhaar1.slice(0, 5) + '9' + aadhaar1.slice(5);
      // d) 1 digit omitted -> 11 digits (inserted during recovery)
      const typo11Short = aadhaar1.slice(0, 6) + aadhaar1.slice(7);

      // Direct resolver checks for 4 typo shapes + low name score + name-only + regNo
      const resSub = resolveIncomingRollNo({
        rollNo: typo12Sub,
        studentName: 'KAVYA SRI LAKSHMI',
        fatherName: 'RAMESH BABU',
        course: 'LL.B. (3-Year)',
        batch: '2026-29',
      });
      const resTrans = resolveIncomingRollNo({
        rollNo: typo12Trans,
        studentName: 'KAVYA SRI LAKSHMI',
        fatherName: 'RAMESH BABU',
        course: 'LL.B. (3-Year)',
        batch: '2026-29',
      });
      const res13 = resolveIncomingRollNo({
        rollNo: typo13Extra,
        studentName: 'KAVYA SRI LAKSHMI',
        fatherName: 'RAMESH BABU',
        course: 'LL.B. (3-Year)',
        batch: '2026-29',
      });
      const res11 = resolveIncomingRollNo({
        rollNo: typo11Short,
        studentName: 'KAVYA SRI LAKSHMI',
        fatherName: 'RAMESH BABU',
        course: 'LL.B. (3-Year)',
        batch: '2026-29',
      });
      const resTypoLowName = resolveIncomingRollNo({
        rollNo: typo12Sub,
        studentName: 'TOTALLY DIFFERENT PERSON',
        fatherName: 'UNKNOWN',
        course: 'LL.B. (3-Year)',
        batch: '2026-29',
      });
      const resNameOnlyMulti = resolveIncomingRollNo({
        rollNo: unknownVerhoeff,
        studentName: 'PRIYA SHARMA',
        fatherName: 'ANIL SHARMA',
        course: 'LL.B. (3-Year)',
        batch: '2026-29',
      });

      // Spin up Express server to test POST /api/exam-fees + Review + Variant + Unlink flows
      const app = express();
      app.use(express.json());
      const adminActor = {
        id: 'usr_admin',
        username: 'admin',
        role: 'admin',
        permissions: { canView: true, canAdd: true, canEdit: true, canDelete: true },
      };
      const requireAuth = (req, _res, next) => { req.authUser = adminActor; next(); };
      const requirePermission = () => (_req, _res, next) => next();
      registerPublicVerifyRoutes(app);
      registerExamFeeRoutes({
        app,
        requireAuth,
        requirePermission,
        extractClientIp: () => '127.0.0.1',
        verifyExamFeeApiKey: (req) =>
          req.headers['x-api-key'] === 'test-key' ? { ok: true } : { ok: false, status: 401, error: 'bad key' },
      });

      const srv = app.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const postFee = async (items) => {
          const r = await fetch(base + '/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-key' },
            body: JSON.stringify({ capture: 'live', items }),
          });
          return await r.json();
        };
        const apiJson = async (url, method = 'GET', bodyObj) => {
          const r = await fetch(base + url, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: bodyObj ? JSON.stringify(bodyObj) : undefined,
          });
          return { status: r.status, body: await r.json() };
        };

        try {
          // A. Push 4 receipts:
          // 1) Exact Aadhaar match -> auto_linked
          // 2) Exact Aadhaar + completely mismatched name -> conflict
          // 3) 1-digit typo + low name -> pending_review
          // 4) Existing register_no -> register_no_exact
          const pushRes = await postFee([
            {
              receipt_id: 'REC-AAD-EXACT',
              receipt_no: 'REC-AAD-EXACT',
              receipt_date: todayIso,
              academic_year: '2026-27',
              fee_head: 'Exam Fee',
              fee_type: 'Regular',
              amount: 1000,
              payment_mode: 'UPI',
              payment_ref: 'UTR-1',
              roll_no: aadhaar1,
              student_name: 'KAVYA SRI LAKSHMI',
              father_name: 'RAMESH BABU',
              course: 'LL.B. (3-Year)',
              batch: '2026–29',
            },
            {
              receipt_id: 'REC-AAD-CONFLICT',
              receipt_no: 'REC-AAD-CONFLICT',
              receipt_date: todayIso,
              academic_year: '2026-27',
              fee_head: 'Exam Fee',
              fee_type: 'Regular',
              amount: 1000,
              payment_mode: 'UPI',
              payment_ref: 'UTR-2',
              roll_no: aadhaar1,
              student_name: 'COMPLETELY UNRELATED NAME',
              father_name: 'SOMEONE ELSE',
              course: 'LL.B. (3-Year)',
              batch: '2026–29',
            },
            {
              receipt_id: 'REC-AAD-TYPO-REV',
              receipt_no: 'REC-AAD-TYPO-REV',
              receipt_date: todayIso,
              academic_year: '2026-27',
              fee_head: 'Exam Fee',
              fee_type: 'Regular',
              amount: 1000,
              payment_mode: 'UPI',
              payment_ref: 'UTR-3',
              roll_no: typo12Sub,
              student_name: 'DIFFERENT NICKNAME',
              father_name: 'RAMESH',
              course: 'LL.B. (3-Year)',
              batch: '2026–29',
            },
            {
              receipt_id: 'REC-REG-EXACT',
              receipt_no: 'REC-REG-EXACT',
              receipt_date: todayIso,
              academic_year: '2026-27',
              fee_head: 'Exam Fee',
              fee_type: 'Regular',
              amount: 1000,
              payment_mode: 'UPI',
              payment_ref: 'UTR-4',
              roll_no: '249029700098',
              student_name: 'ARJUN VARMA',
              father_name: 'SURESH VARMA',
              course: 'LL.B. (3-Year)',
              batch: '2024–27',
            },
          ]);

          const feeExact = db.prepare('SELECT id, roll_no, matched, matched_student_id FROM exam_fees WHERE receipt_id = ?').get('REC-AAD-EXACT');
          const feeConflict = db.prepare('SELECT id, roll_no, matched, matched_student_id FROM exam_fees WHERE receipt_id = ?').get('REC-AAD-CONFLICT');
          const feeTypoRev = db.prepare('SELECT id, roll_no, matched, matched_student_id FROM exam_fees WHERE receipt_id = ?').get('REC-AAD-TYPO-REV');
          const feeRegExact = db.prepare('SELECT id, roll_no, matched, matched_student_id FROM exam_fees WHERE receipt_id = ?').get('REC-REG-EXACT');

          const revConflict = db.prepare('SELECT id, status, entered_kind, match_method FROM fee_match_reviews WHERE exam_fee_id = ?').get(feeConflict.id);
          const revTypo = db.prepare('SELECT id, status, entered_kind, match_method, aadhaar_distance FROM fee_match_reviews WHERE exam_fee_id = ?').get(feeTypoRev.id);

          // B. Staff confirms typo review + saves aadhaar_variant alias
          const confirmRes = await apiJson('/api/fee-matches/reviews/' + revTypo.id + '/confirm', 'POST', {
            studentId: 'stu_fy_1',
            note: 'Verified Aadhaar slip at counter',
            saveAadhaarVariant: true,
          });

          // Second receipt with the SAME typo now matches IMMEDIATELY via aadhaar_variant_exact
          const variantResolution = resolveIncomingRollNo({
            rollNo: typo12Sub,
            studentName: 'KAVYA SRI LAKSHMI',
            fatherName: 'RAMESH BABU',
            course: 'LL.B. (3-Year)',
            batch: '2026-29',
          });

          // C. Test 1-click Unlink on REC-AAD-EXACT
          const unlinkRes = await apiJson('/api/exam-fees/' + feeExact.id + '/unlink', 'POST', {
            reason: 'Wrong Aadhaar linked by mistake',
          });
          const feeExactAfterUnlink = db.prepare('SELECT matched, matched_student_id, classification FROM exam_fees WHERE id = ?').get(feeExact.id);
          const revExactAfterUnlink = db.prepare('SELECT status, match_method FROM fee_match_reviews WHERE exam_fee_id = ?').get(feeExact.id);

          // D. Test Aadhaar reveal (RBAC + reason + audit) and Aadhaar delete + redaction
          let staffRevealErr = '';
          try {
            revealStudentAadhaar({
              studentId: 'stu_fy_1',
              reason: 'Verification check',
              actor: { id: 'usr_staff', username: 'staff1', role: 'staff' },
            });
          } catch (e) {
            staffRevealErr = e.message;
          }

          let emptyReasonErr = '';
          try {
            revealStudentAadhaar({
              studentId: 'stu_fy_1',
              reason: 'ok',
              actor: { id: 'usr_admin', username: 'admin', role: 'admin' },
            });
          } catch (e) {
            emptyReasonErr = e.message;
          }

          const revealed = revealStudentAadhaar({
            studentId: 'stu_fy_1',
            reason: 'Checking original admission Aadhaar sheet',
            actor: { id: 'usr_admin', username: 'admin', role: 'admin' },
            ipAddress: '127.0.0.1',
          });
          const revealAudit = db.prepare("SELECT action, target, reason FROM audit_logs WHERE action = 'AADHAAR_FULL_VIEWED'").get();

          const idSummaryBeforeDel = getStudentIdentifiersMasked('stu_fy_1');

          deleteStudentAadhaar({
            studentId: 'stu_fy_1',
            reason: 'Student requested Aadhaar removal per privacy policy',
            actor: { id: 'usr_admin', username: 'admin', role: 'admin' },
          });
          const idSummaryAfterDel = getStudentIdentifiersMasked('stu_fy_1');
          const stuDbAfterDel = db.prepare('SELECT aadhaar_enc, aadhaar_last4, aadhaar_hmac FROM students WHERE id = ?').get('stu_fy_1');
          const delAudit = db.prepare("SELECT action, target, reason FROM audit_logs WHERE action = 'AADHAAR_DELETED'").get();

          // Redaction helper test: redacts Verhoeff Aadhaar (spaced or plain) while preserving AKNU regNo
          const redactedText = redactAadhaarInString('Aadhaar ' + aadhaar1 + ' and spaced ' + aadhaar2.slice(0,4) + ' ' + aadhaar2.slice(4,8) + ' ' + aadhaar2.slice(8,12) + ' reg 249029700098');

          // Verification page pending RegNo + never leaks plaintext Aadhaar
          db.prepare(\`
            INSERT INTO exam_notifications (
              id, reference_no, title, session_label, semesters_by_programme_json,
              apply_from, start_date, last_date_no_fine, last_date_with_fine, status, created_by, created_at, updated_at
            ) VALUES ('notif_fy', 'ANUR-FY-1', 'AKNU LLB Sem 1 Dec 2026', 'Dec 2026', '{"LLB":[1]}', ?, ?, ?, ?, 'open', 'admin', ?, ?)
          \`).run(todayIso, todayIso, todayIso, todayIso, now, now);

          db.prepare(\`
            INSERT INTO exam_acknowledgements (
              id, notification_id, student_id, roll_no, acknowledgement_no, verification_token,
              regular_summary_json, supplementary_summary_json,
              total_fee_due, total_fee_paid, receipt_nos_json, transaction_ids_json,
              status, is_partial, issued_by, issued_at
            ) VALUES (
              'ack_fy_1', 'notif_fy', 'stu_fy_1', '', 'RGIL/ACK/2026/0101-AB12', 'VERIF-FY-01',
              '[{"semester":1,"status":"Paid","feeDue":1000,"feePaid":1000,"subjectsCount":5}]', '[]',
              1000, 1000, '["REC-AAD-EXACT"]', '["UTR-1"]',
              'Issued', 0, 'admin', ?
            )
          \`).run(now);
          const verifyRes = await fetch(base + '/verify?ack=' + encodeURIComponent('RGIL/ACK/2026/0101-AB12'));
          const verifyHtml = { statusCode: verifyRes.status, html: await verifyRes.text() };

          console.log(JSON.stringify({
            aadhaar1,
            aadhaar2,
            resSub: { matched: resSub.matched, id: resSub.matchedStudentId, dist: resSub.aadhaarDistance, method: resSub.matchMethod },
            resTrans: { matched: resTrans.matched, id: resTrans.matchedStudentId, dist: resTrans.aadhaarDistance, method: resTrans.matchMethod },
            res13: { matched: res13.matched, id: res13.matchedStudentId, dist: res13.aadhaarDistance, method: res13.matchMethod },
            res11: { matched: res11.matched, id: res11.matchedStudentId, dist: res11.aadhaarDistance, method: res11.matchMethod },
            resTypoLowName: { matched: resTypoLowName.matched, reviewStatus: resTypoLowName.reviewStatus, dist: resTypoLowName.aadhaarDistance },
            resNameOnlyMulti: { matched: resNameOnlyMulti.matched, reviewStatus: resNameOnlyMulti.reviewStatus, candidateCount: resNameOnlyMulti.candidates.length, method: resNameOnlyMulti.matchMethod },
            pushRes,
            feeExact,
            feeConflict,
            feeTypoRev,
            feeRegExact,
            revConflict,
            revTypo,
            confirmStatus: confirmRes.status,
            confirmBody: { ok: confirmRes.body.ok, variantAdded: confirmRes.body.variantAdded, status: confirmRes.body.review?.status },
            variantResolution: { matched: variantResolution.matched, method: variantResolution.matchMethod, dist: variantResolution.aadhaarDistance, id: variantResolution.matchedStudentId },
            unlinkStatus: unlinkRes.status,
            feeExactAfterUnlink,
            revExactAfterUnlink,
            staffRevealErr,
            emptyReasonErr,
            revealed,
            revealAudit,
            idSummaryBeforeDel,
            idSummaryAfterDel,
            stuDbAfterDel,
            delAudit,
            redactedText,
            verifyHtmlHasPending: verifyHtml.html.includes('Register No: pending'),
            verifyHtmlStatus: verifyHtml.statusCode,
          }));
        } finally {
          srv.close();
        }
      });
    `;

    const res = runProbe(dbFile, probeCode);

    // 1. Exact Aadhaar & 4 typo variants
    assert.equal(res.feeExact.matched, 1);
    assert.equal(res.feeExact.matched_student_id, 'stu_fy_1');
    assert.ok(res.feeExact.roll_no.startsWith('XXXX XXXX '));
    assert.ok(!res.feeExact.roll_no.includes(res.aadhaar1));

    assert.equal(res.resSub.matched, true);
    assert.equal(res.resSub.id, 'stu_fy_1');
    assert.equal(res.resSub.dist, 1);
    assert.equal(res.resSub.method, 'aadhaar_typo_auto');

    assert.equal(res.resTrans.matched, true);
    assert.equal(res.resTrans.id, 'stu_fy_1');
    assert.equal(res.resTrans.dist, 1);

    assert.equal(res.res13.matched, true);
    assert.equal(res.res13.id, 'stu_fy_1');
    assert.equal(res.res13.dist, 1);

    assert.equal(res.res11.matched, true);
    assert.equal(res.res11.id, 'stu_fy_1');
    assert.equal(res.res11.dist, 1);

    // 3. 1-digit typo + low name score -> pending_review
    assert.equal(res.resTypoLowName.matched, false);
    assert.equal(res.resTypoLowName.reviewStatus, 'pending_review');
    assert.equal(res.feeTypoRev.matched, 0);
    assert.equal(res.revTypo.status, 'pending_review');
    assert.equal(res.revTypo.aadhaar_distance, 1);

    // 4. Exact Aadhaar + mismatched name -> conflict
    assert.equal(res.feeConflict.matched, 0);
    assert.equal(res.feeConflict.matched_student_id, '');
    assert.equal(res.revConflict.status, 'conflict');
    assert.equal(res.revConflict.match_method, 'aadhaar_name_conflict');

    // 5. Multiple candidates / Name-only -> pending_review, NEVER auto-linked
    assert.equal(res.resNameOnlyMulti.matched, false);
    assert.equal(res.resNameOnlyMulti.reviewStatus, 'pending_review');
    assert.equal(res.resNameOnlyMulti.method, 'name_suggestion_only');
    assert.ok(res.resNameOnlyMulti.candidateCount >= 2);

    // 6. Staff confirms typo match -> saves aadhaar_variant -> next receipt matches immediately
    assert.equal(res.confirmStatus, 200);
    assert.equal(res.confirmBody.ok, true);
    assert.equal(res.confirmBody.variantAdded, true);
    assert.equal(res.confirmBody.status, 'confirmed');
    assert.equal(res.variantResolution.matched, true);
    assert.equal(res.variantResolution.method, 'aadhaar_variant_exact');
    assert.equal(res.variantResolution.dist, 0);
    assert.equal(res.variantResolution.id, 'stu_fy_1');

    // 7. 1-click Unlink
    assert.equal(res.unlinkStatus, 200);
    assert.equal(res.feeExactAfterUnlink.matched, 0);
    assert.equal(res.feeExactAfterUnlink.matched_student_id, '');
    assert.ok(['Unallocated', 'Historical'].includes(res.feeExactAfterUnlink.classification));
    assert.equal(res.revExactAfterUnlink.status, 'pending_review');
    assert.equal(res.revExactAfterUnlink.match_method, 'unlinked');

    // 8. RBAC + Reveal + Audit + Delete + Redaction
    assert.ok(res.staffRevealErr.startsWith('FORBIDDEN:'));
    assert.ok(res.emptyReasonErr.startsWith('BAD_REQUEST:'));
    assert.equal(res.revealed.aadhaarNumber, res.aadhaar1);
    assert.equal(res.revealAudit.action, 'AADHAAR_FULL_VIEWED');
    assert.equal(res.revealAudit.reason, 'Checking original admission Aadhaar sheet');

    assert.equal(res.idSummaryBeforeDel.hasStoredAadhaar, true);
    assert.equal(res.idSummaryBeforeDel.regNoPending, true);
    assert.ok(res.idSummaryBeforeDel.identifiers.some((i: any) => i.type === 'aadhaar_variant'));
    assert.equal(res.idSummaryAfterDel.hasStoredAadhaar, false);
    assert.equal(res.idSummaryAfterDel.aadhaarMasked, '');
    assert.equal(res.stuDbAfterDel.aadhaar_enc, '');
    assert.equal(res.stuDbAfterDel.aadhaar_last4, '');
    assert.equal(res.stuDbAfterDel.aadhaar_hmac, '');
    assert.equal(res.delAudit.action, 'AADHAAR_DELETED');

    assert.ok(!res.redactedText.includes(res.aadhaar1));
    assert.ok(!res.redactedText.includes(res.aadhaar2));
    assert.ok(res.redactedText.includes('249029700098'));

    // 10. Pending register no in /verify
    assert.equal(res.verifyHtmlStatus, 200);
    assert.equal(res.verifyHtmlHasPending, true);

    // 11. Existing register_no matching untouched
    assert.equal(res.feeRegExact.matched, 1);
    assert.equal(res.feeRegExact.matched_student_id, 'stu_reg_2');
    assert.equal(res.feeRegExact.roll_no, '249029700098');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Stage 1 Bulk First-Year Upload: Verhoeff/duplicate preview, atomic import with pending regNo, waiting fee auto-link, undo & pre-migration backup', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-fy-upload-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    // Seed a legacy pre-migration SQLite DB (students.reg_no NOT NULL, no identifiers table)
    const legacy = new DatabaseSync(dbFile);
    legacy.exec(`
      CREATE TABLE students (
        id TEXT PRIMARY KEY,
        reg_no TEXT NOT NULL,
        course TEXT NOT NULL DEFAULT '',
        batch TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Active',
        deleted INTEGER NOT NULL DEFAULT 0,
        data_json TEXT NOT NULL,
        owner_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacy
      .prepare(
        `INSERT INTO students (id, reg_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
         VALUES ('stu_legacy_1', '249029700001', 'LL.B. (3-Year)', '2024–27', 'Provisional', 0, ?, 'usr_admin', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(JSON.stringify({ id: 'stu_legacy_1', regNo: '249029700001', fullName: 'LEGACY ONE', course: 'LL.B. (3-Year)', batch: '2024–27' }));
    legacy.close();

    const probeCode = `
      import fs from 'node:fs';
      import path from 'node:path';
      import { db } from './server/db.ts';
      import { makeVerhoeffAadhaar } from './server/aadhaarCrypto.ts';
      import {
        importFirstYearStudents,
        listFirstYearUploadBatches,
        previewFirstYearStudents,
        resolveIncomingRollNo,
        undoFirstYearUploadBatch,
        upsertFeeMatchReviewForReceipt,
      } from './server/studentIdentity.ts';

      const now = '2026-12-25T05:10:00.000Z';
      const todayIso = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

      // Verify pre-migration backup was created and legacy student migrated into identifiers table
      const backupDir = path.join(path.dirname(process.env.DB_PATH), 'backups');
      const backups = fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [];
      const legacyRegIdent = db.prepare("SELECT type, student_id FROM identifiers WHERE student_id = 'stu_legacy_1'").get();

      const validAadhaar1 = makeVerhoeffAadhaar('51928374651');
      const validAadhaar2 = makeVerhoeffAadhaar('61928374652');
      // Corrupt check digit -> Verhoeff invalid
      const badAadhaar = validAadhaar1.slice(0, 11) + String((Number(validAadhaar1[11]) + 1) % 10);

      // Insert a waiting Aadhaar receipt BEFORE uploading first-year students
      const resWait = resolveIncomingRollNo({
        rollNo: validAadhaar1,
        studentName: 'ANANYA RAO',
        fatherName: 'MOHAN RAO',
        course: 'LL.B. (3-Year)',
        batch: '2026-29',
      });
      db.prepare(\`
        INSERT INTO exam_fees (
          id, receipt_id, receipt_no, receipt_date, academic_year,
          fee_head, fee_type, amount, payment_mode, payment_ref,
          counter, roll_no, student_name, father_name,
          course, batch, fee_student_id, matched_student_id, matched,
          source, capture, received_at, classification, timing_classification,
          historical_override, synced_at, created_at, updated_at
        ) VALUES (
          'ef_fy_wait_1', 'REC-FY-WAIT-1', 'REC-FY-WAIT-1', ?, '2026-27',
          'Exam Fee', 'Regular', 1000, 'UPI', 'UTR-FY-1',
          'Main', ?, 'ANANYA RAO', 'MOHAN RAO',
          'LL.B. (3-Year)', '2026–29', '', '', 0,
          'fee-counter', 'live', ?, 'Unallocated', 'Live',
          0, ?, ?, ?
        )
      \`).run(todayIso, resWait.storedRollNo, now, now, now, now);

      upsertFeeMatchReviewForReceipt({
        examFeeId: 'ef_fy_wait_1',
        receiptId: 'REC-FY-WAIT-1',
        receiptNo: 'REC-FY-WAIT-1',
        receiptDate: todayIso,
        feeHead: 'Exam Fee',
        feeType: 'Regular',
        amount: 1000,
        studentName: 'ANANYA RAO',
        fatherName: 'MOHAN RAO',
        course: 'LL.B. (3-Year)',
        batch: '2026–29',
        resolution: resWait,
      });

      const rawRows = [
        {
          rowNumber: 1,
          admission_no: 'RGIL-2026-101',
          name: 'ANANYA RAO',
          father_name: 'MOHAN RAO',
          dob: '2004-05-10',
          gender: 'Female',
          aadhaar: validAadhaar1,
          course: 'LL.B. (3-Year)',
          batch: '2026-29',
        },
        {
          rowNumber: 2,
          admission_no: 'RGIL-2026-102',
          name: 'BHAVYA DEVI',
          father_name: 'RAJU',
          dob: '2005-03-14',
          gender: 'Female',
          aadhaar: validAadhaar2,
          course: 'B.A. LL.B. (5-Year)',
          batch: '2026-31',
        },
        {
          rowNumber: 3,
          admission_no: 'RGIL-2026-103',
          name: 'BAD AADHAAR STUDENT',
          father_name: 'PARENT',
          dob: '2004-01-01',
          gender: 'Male',
          aadhaar: badAadhaar,
          course: 'LL.B. (3-Year)',
          batch: '2026-29',
        },
        {
          rowNumber: 4,
          admission_no: 'RGIL-2026-101',
          name: 'DUPLICATE ADM',
          father_name: 'PARENT 2',
          dob: '2004-02-02',
          gender: 'Male',
          aadhaar: '',
          course: 'LL.B. (3-Year)',
          batch: '2026-29',
        },
      ];

      const preview = previewFirstYearStudents(rawRows);

      // Strict import without skipInvalidAndDuplicates should reject
      let strictBlockedErr = '';
      try {
        importFirstYearStudents({
          rows: rawRows,
          fileName: 'fy-test.xlsx',
          skipInvalidAndDuplicates: false,
          actor: { id: 'usr_admin', username: 'admin', role: 'admin' },
        });
      } catch (e) {
        strictBlockedErr = e.message;
      }

      // Import with skipInvalidAndDuplicates = true
      const imported = importFirstYearStudents({
        rows: rawRows,
        fileName: 'fy-test.xlsx',
        skipInvalidAndDuplicates: true,
        actor: { id: 'usr_admin', username: 'admin', role: 'admin' },
      });

      const stu1Db = db.prepare('SELECT id, reg_no, admission_no, aadhaar_last4 FROM students WHERE admission_no = ?').get('RGIL-2026-101');
      const feeWaitAfterImport = db.prepare('SELECT matched, matched_student_id FROM exam_fees WHERE id = ?').get('ef_fy_wait_1');
      const batchesBeforeUndo = listFirstYearUploadBatches();

      // Undo batch
      const undoRes = undoFirstYearUploadBatch({
        batchId: imported.batchId,
        reason: 'Wrong batch uploaded',
        actor: { id: 'usr_admin', username: 'admin', role: 'admin' },
      });
      const stu1AfterUndo = db.prepare('SELECT id FROM students WHERE admission_no = ?').get('RGIL-2026-101');
      const feeWaitAfterUndo = db.prepare('SELECT matched, matched_student_id FROM exam_fees WHERE id = ?').get('ef_fy_wait_1');
      const batchesAfterUndo = listFirstYearUploadBatches();

      console.log(JSON.stringify({
        backups,
        legacyRegIdent,
        previewCounts: {
          total: preview.totalRows,
          valid: preview.validCount,
          error: preview.errorCount,
          duplicate: preview.duplicateCount,
          row3Status: preview.rows[2].status,
          row4Status: preview.rows[3].status,
        },
        strictBlockedErr,
        imported: {
          importedCount: imported.importedCount,
          skippedCount: imported.skippedCount,
          autoLinkedFeesCount: imported.autoLinkedFeesCount,
          firstId: imported.students[0]?.id,
          firstRegNoPending: imported.students[0]?.regNoPending,
        },
        stu1Db,
        feeWaitAfterImport,
        batchesBeforeUndoCount: batchesBeforeUndo.length,
        undoRes,
        stu1AfterUndo: stu1AfterUndo ?? null,
        feeWaitAfterUndo,
        batchUndoneAt: batchesAfterUndo[0]?.undoneAt || null,
      }));
    `;

    const res = runProbe(dbFile, probeCode);

    assert.ok(res.backups.some((f: string) => f.includes('pre-aadhaar-identity')));
    assert.equal(res.legacyRegIdent.type, 'register_no');
    assert.equal(res.legacyRegIdent.student_id, 'stu_legacy_1');

    assert.equal(res.previewCounts.total, 4);
    assert.equal(res.previewCounts.valid, 2);
    assert.equal(res.previewCounts.error, 1);
    assert.equal(res.previewCounts.duplicate, 1);
    assert.equal(res.previewCounts.row3Status, 'error');
    assert.equal(res.previewCounts.row4Status, 'duplicate');
    assert.ok(res.strictBlockedErr.startsWith('BAD_REQUEST:'));

    assert.equal(res.imported.importedCount, 2);
    assert.equal(res.imported.skippedCount, 2);
    assert.equal(res.imported.autoLinkedFeesCount, 1);
    assert.ok(String(res.imported.firstId).startsWith('stu_'));
    assert.equal(res.imported.firstRegNoPending, true);

    assert.equal(res.stu1Db.reg_no, null);
    assert.equal(res.feeWaitAfterImport.matched, 1);
    assert.equal(res.feeWaitAfterImport.matched_student_id, res.stu1Db.id);
    assert.equal(res.batchesBeforeUndoCount, 1);

    assert.equal(res.undoRes.ok, true);
    assert.equal(res.undoRes.removedStudentsCount, 2);
    assert.equal(res.undoRes.unlinkedFeesCount, 1);
    assert.equal(res.stu1AfterUndo, null);
    assert.equal(res.feeWaitAfterUndo.matched, 0);
    assert.equal(res.feeWaitAfterUndo.matched_student_id, '');
    assert.ok(res.batchUndoneAt);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Deleted student Aadhaar number can be reused when re-adding a student, while active duplicates remain blocked', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-del-readd-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    const probeCode = `
      import { db } from './server/db.ts';
      import { makeVerhoeffAadhaar } from './server/aadhaarCrypto.ts';
      import { syncStudentIdentifiers } from './server/studentIdentity.ts';

      const aad = makeVerhoeffAadhaar('41234567890');
      const now = new Date().toISOString();

      const insertStu = (id, deleted) => {
        db.prepare(\`
          INSERT INTO students (
            id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_hmac, aadhaar_consent_note,
            course, batch, status, deleted, data_json, owner_id, created_at, updated_at
          ) VALUES (?, NULL, ?, '', '', '', '', 'LL.B. (3-Year)', '2026-29', 'Provisional', ?, ?, 'usr_admin', ?, ?)
        \`).run(id, 'ADM-' + id, deleted, JSON.stringify({ id, fullName: 'TEST ' + id }), now, now);
      };

      // 1. Active student saves Aadhaar
      insertStu('stu_active_1', 0);
      syncStudentIdentifiers({
        studentId: 'stu_active_1',
        admissionNo: 'ADM-stu_active_1',
        rawAadhaar: aad,
        source: 'manual_add',
      });

      // 2. Second active student attempting same Aadhaar MUST fail
      insertStu('stu_active_2', 0);
      let activeConflictErr = '';
      try {
        syncStudentIdentifiers({
          studentId: 'stu_active_2',
          admissionNo: 'ADM-stu_active_2',
          rawAadhaar: aad,
          source: 'manual_add',
        });
      } catch (e) {
        activeConflictErr = e.message;
      }

      // 3. Mark stu_active_1 soft-deleted while leaving its stale row in identifiers (simulating pre-fix DB)
      db.prepare('UPDATE students SET deleted = 1 WHERE id = ?').run('stu_active_1');

      // 4. Re-adding with stu_active_2 succeeds and reassigns the identifier row cleanly
      const synced = syncStudentIdentifiers({
        studentId: 'stu_active_2',
        admissionNo: 'ADM-stu_active_2',
        rawAadhaar: aad,
        source: 'manual_add',
      });
      const ownerAfterReadd = db
        .prepare("SELECT student_id FROM identifiers WHERE type = 'aadhaar' AND lookup_hash = ?")
        .get(synced.aadhaarHmac);

      console.log(JSON.stringify({ activeConflictErr, syncedLast4: synced.aadhaarLast4, ownerAfterReadd }));
    `;

    const res = runProbe(dbFile, probeCode);
    assert.equal(res.activeConflictErr, 'Another active student already uses this Aadhaar number.');
    assert.equal(res.syncedLast4.length, 4);
    assert.equal(res.ownerAfterReadd.student_id, 'stu_active_2');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

