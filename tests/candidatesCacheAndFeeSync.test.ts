import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { StudentRecord } from '../src/types/academic.ts';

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
    fatherName: 'Father Test',
    motherName: 'Mother Test',
    parentMobile: '9876543210',
    occupation: '',
    doorStreet: '',
    areaMandal: '',
    district: 'Kakinada',
    state: 'Andhra Pradesh',
    pinCode: '533001',
    mobile: '9876543210',
    email: `${regNo}@rgil.test`,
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

test('Candidates endpoint caches unchanged state, serves known_version fast-path, and refreshes immediately after live POST /api/exam-fees', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-cands-cache-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');

  const today = new Date();
  const windowStartIso = new Date(today.getTime() - 10 * 86_400_000).toISOString().slice(0, 10);
  const todayIso = today.toISOString().slice(0, 10);
  const windowEndIso = new Date(today.getTime() + 15 * 86_400_000).toISOString().slice(0, 10);

  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE students (
        id TEXT PRIMARY KEY, reg_no TEXT NOT NULL, course TEXT NOT NULL, batch TEXT NOT NULL,
        status TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, data_json TEXT NOT NULL,
        owner_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE results (
        id TEXT PRIMARY KEY, student_id TEXT NOT NULL, reg_no TEXT NOT NULL, semester INTEGER NOT NULL,
        paper_code TEXT NOT NULL, status TEXT NOT NULL, data_json TEXT NOT NULL,
        owner_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT, actor_username TEXT NOT NULL,
        actor_role TEXT NOT NULL, action TEXT NOT NULL, target TEXT, details TEXT,
        ip_address TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE readmission_history (
        id TEXT PRIMARY KEY, student_id TEXT NOT NULL, reg_no TEXT NOT NULL,
        student_name TEXT NOT NULL DEFAULT '', order_id TEXT NOT NULL DEFAULT '',
        order_no TEXT NOT NULL DEFAULT '', order_date TEXT NOT NULL DEFAULT '',
        prev_course TEXT NOT NULL DEFAULT '', prev_academic_year TEXT NOT NULL DEFAULT '',
        prev_semester INTEGER, prev_college TEXT NOT NULL DEFAULT '',
        break_of_study_years TEXT NOT NULL DEFAULT '', target_course TEXT NOT NULL DEFAULT '',
        target_academic_year TEXT NOT NULL DEFAULT '', target_semester INTEGER,
        target_college TEXT NOT NULL DEFAULT '', original_batch TEXT NOT NULL DEFAULT '',
        continuing_batch TEXT NOT NULL DEFAULT '', direction TEXT NOT NULL DEFAULT 'readmission_rgil',
        transfer_status TEXT NOT NULL DEFAULT 'Readmitted', target_status TEXT NOT NULL DEFAULT 'Provisional',
        remarks TEXT NOT NULL DEFAULT '', applied_by_id TEXT NOT NULL DEFAULT '',
        applied_by_username TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
      );
      CREATE TABLE batch_semester_progress (
        id TEXT PRIMARY KEY, programme TEXT NOT NULL, course_key TEXT NOT NULL, batch TEXT NOT NULL,
        current_semester INTEGER NOT NULL DEFAULT 1, additional_semesters_json TEXT NOT NULL DEFAULT '[]',
        highest_result_semester INTEGER NOT NULL DEFAULT 0, confirmed INTEGER NOT NULL DEFAULT 0,
        history_json TEXT NOT NULL DEFAULT '[]', updated_by TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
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
        timing_classification TEXT NOT NULL DEFAULT 'Historical',
        classification TEXT NOT NULL DEFAULT 'Unallocated',
        classification_reason TEXT NOT NULL DEFAULT '',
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

    const s1 = makeStudent('stu_0066', '249029700066', 'Student Six Six');
    raw.prepare(
      `INSERT INTO students (id, reg_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, 'usr_admin', ?, ?)`,
    ).run(s1.id, s1.regNo, s1.course, s1.batch, s1.status, JSON.stringify(s1), now, now);
    raw.close();

    const probeCode = `
      import express from 'express';
      import { registerExamFeeRoutes } from './server/examFees.ts';
      import {
        buildNotificationCandidatesPayload,
        getExamNotificationById,
        registerExamNotificationRoutes,
      } from './server/examNotifications.ts';

      const app = express();
      app.use(express.json());
      const requireAuth = (req, _res, next) => {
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
          return { status: r.status, body: await r.json(), headers: Object.fromEntries(r.headers.entries()) };
        };
        try {
          const createNotif = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'ANUR/2026/CACHE',
              title: 'AKNU Cache & Live Sync Test',
              sessionLabel: 'Dec 2026',
              semestersByProgramme: { LLB: [5], BALLB: [], BBALLB: [] },
              optionalPapersByTarget: { 'LLB:5': 'LLB-S5-05A' },
              confirmOptionalPapers: true,
              status: 'open',
              applyFrom: ${JSON.stringify(windowStartIso)},
              startDate: ${JSON.stringify(windowStartIso)},
              lastDateNoFine: ${JSON.stringify(windowEndIso)},
              lastDateWithFine: ${JSON.stringify(windowEndIso)},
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
          const notifObj = getExamNotificationById(notifId);

          // 1. Cold load builds payload & populates cache
          const cands1 = await j('/api/exam-notifications/' + notifId + '/candidates');
          const directA = buildNotificationCandidatesPayload(notifObj);
          const directB = buildNotificationCandidatesPayload(notifObj);
          const sameIdentityOnCacheHit = directA === directB;

          // 2. HTTP known_version fast path returns unchanged: true
          const candsUnchanged = await j(
            '/api/exam-notifications/' + notifId + '/candidates?known_version=' + encodeURIComponent(cands1.body.cacheVersion),
          );

          // 3. Preflight OPTIONS from https://www.rgil.in includes private network CORS headers
          const optRes = await fetch(base + '/api/exam-fees', {
            method: 'OPTIONS',
            headers: {
              Origin: 'https://www.rgil.in',
              'Access-Control-Request-Method': 'POST',
              'Access-Control-Request-Headers': 'Content-Type, X-API-Key',
              'Access-Control-Request-Private-Network': 'true',
            },
          });

          // 4. Push live receipt via POST /api/exam-fees (Tampermonkey v3.3 shape)
          const pushLive = await j('/api/exam-fees', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-API-Key': 'test-secret-key',
              Origin: 'https://www.rgil.in',
            },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: '9101',
                receipt_no: 'OTH-9101',
                receipt_date: ${JSON.stringify(todayIso)},
                counter: 'Counter 1',
                payment_mode: 'UPI',
                payment_ref: 'TXN9101',
                academic_year: '2026-27',
                student_name: 'Student Six Six',
                roll_no: '249029700066',
                father_name: 'Father Test',
                course: 'LL.B. (3-Year)',
                batch: '2024-27',
                fee_student_id: '9001',
                fee_head: 'UG Exam Fee',
                fee_type: 'Regular',
                amount: 1000,
                capture: 'live',
              }],
            }),
          });

          // 5. Polling with old known_version + since_seq returns delta payload for changed student only
          const candsDelta = await j(
            '/api/exam-notifications/' + notifId + '/candidates?known_version=' + encodeURIComponent(cands1.body.cacheVersion) + '&since_seq=' + encodeURIComponent(String(cands1.body.deltaSeq || 0)),
          );

          // 6. Polling with old known_version without since_seq returns FULL refreshed payload (not unchanged)
          const candsAfterLive = await j(
            '/api/exam-notifications/' + notifId + '/candidates?known_version=' + encodeURIComponent(cands1.body.cacheVersion),
          );

          // 7. Polling with new cacheVersion + new deltaSeq hits unchanged: true again
          const candsUnchanged2 = await j(
            '/api/exam-notifications/' + notifId + '/candidates?known_version=' + encodeURIComponent(candsAfterLive.body.cacheVersion) + '&since_seq=' + encodeURIComponent(String(candsAfterLive.body.deltaSeq || 0)),
          );

          // 8. Exam fee records include semester resolution (allocated live receipt + unallocated historical receipt)
          const { db } = await import('./server/db.ts');
          const { listExamFeeRecords } = await import('./server/examFees.ts');
          const { cleanupBbaFromNotifications } = await import('./server/examNotifications.ts');
          const pastIso = '2025-11-10';
          const nowIso = new Date().toISOString();
          db.prepare(
            "INSERT INTO exam_fees (" +
              "id, receipt_id, receipt_no, receipt_date, academic_year, " +
              "fee_head, fee_type, amount, payment_mode, payment_ref, " +
              "counter, roll_no, student_name, father_name, course, batch, " +
              "fee_student_id, matched_student_id, matched, source, " +
              "capture, received_at, timing_classification, classification, " +
              "classification_reason, historical_override, synced_at, created_at, updated_at" +
            ") VALUES ('ef_hist_1', '9000', 'OTH-9000', ?, '2025-26', 'UG Exam Fee', 'Regular', 1000, 'Cash', '', 'C1', '249029700066', 'Student Six Six', 'Father Test', 'LL.B. (3-Year)', '2024–27', '9001', 'stu_0066', 1, 'fee-counter', 'manual', ?, 'Historical', 'Historical', 'Historical date', 1, ?, ?, ?)",
          ).run(pastIso, nowIso, nowIso, nowIso, nowIso);
          const feeList = listExamFeeRecords({ includeDeleted: false });

          // 9. cleanupBbaFromNotifications strips BBA from existing notification rows
          db.prepare(
            "UPDATE exam_notifications SET title = 'AKNU 3 Years of L.L.B/ 5 Years of B.A.L.L.B and BBA/LLB III & V Semester' WHERE id = ?",
          ).run(notifId);
          const cleanedBbaCount = cleanupBbaFromNotifications();
          const cleanedNotif = getExamNotificationById(notifId);

          console.log(JSON.stringify({
            cands1,
            sameIdentityOnCacheHit,
            candsUnchanged,
            optStatus: optRes.status,
            optAllowPrivate: optRes.headers.get('access-control-allow-private-network'),
            optAllowOrigin: optRes.headers.get('access-control-allow-origin'),
            pushLive,
            candsDelta,
            candsAfterLive,
            candsUnchanged2,
            feeListItems: feeList.items,
            cleanedBbaCount,
            cleanedNotifTitle: cleanedNotif?.title || '',
          }));
        } finally {
          srv.close();
        }
      });
    `;

    const out = execFileSync(
      'npx',
      ['tsx', '--input-type=module', '-e', probeCode],
      {
        cwd: process.cwd(),
        env: { ...process.env, DB_PATH: dbPath },
        encoding: 'utf8',
      },
    );
    const data = JSON.parse(out.trim().split('\n').pop()!);

    assert.equal(data.cands1.status, 200);
    assert.ok(data.cands1.body.cacheVersion);
    assert.equal(typeof data.cands1.body.deltaSeq, 'number');
    assert.equal(data.cands1.body.regular[0].registrationStatus, 'Eligible');
    assert.equal(data.cands1.body.regular[0].feePaid, 0);

    assert.equal(data.sameIdentityOnCacheHit, true);

    assert.equal(data.candsUnchanged.status, 200);
    assert.equal(data.candsUnchanged.body.unchanged, true);
    assert.equal(data.candsUnchanged.body.version, data.cands1.body.cacheVersion);

    assert.equal(data.optStatus, 204);
    assert.equal(data.optAllowPrivate, 'true');
    assert.equal(data.optAllowOrigin, 'https://www.rgil.in');

    assert.equal(data.pushLive.status, 200);
    assert.equal(data.pushLive.body.ok, true);
    assert.equal(data.pushLive.body.upserted, 1);
    assert.equal(data.pushLive.body.capture, 'live');
    assert.equal(data.pushLive.body.reconciledNotifications, 1);

    // Delta response check
    assert.equal(data.candsDelta.status, 200);
    assert.equal(data.candsDelta.body.mode, 'delta');
    assert.deepEqual(data.candsDelta.body.changedStudentIds, ['stu_0066']);
    assert.equal(data.candsDelta.body.changedRegular[0].studentId, 'stu_0066');
    assert.equal(data.candsDelta.body.changedRegular[0].registrationStatus, 'Paid');
    assert.equal(data.candsDelta.body.changedRegular[0].feePaid, 1000);

    assert.equal(data.candsAfterLive.status, 200);
    assert.equal(data.candsAfterLive.body.unchanged, undefined);
    assert.notEqual(data.candsAfterLive.body.cacheVersion, data.cands1.body.cacheVersion);
    assert.equal(data.candsAfterLive.body.regular[0].registrationStatus, 'Paid');
    assert.equal(data.candsAfterLive.body.regular[0].feePaid, 1000);
    assert.deepEqual(data.candsAfterLive.body.regular[0].receiptNos, ['OTH-9101']);

    assert.equal(data.candsUnchanged2.status, 200);
    assert.equal(data.candsUnchanged2.body.unchanged, true);
    assert.equal(data.candsUnchanged2.body.version, data.candsAfterLive.body.cacheVersion);

    // Semester metadata enrichment on fee records
    const liveFee = data.feeListItems.find((f: { receiptId: string }) => f.receiptId === '9101');
    const histFee = data.feeListItems.find((f: { receiptId: string }) => f.receiptId === '9000');
    assert.ok(liveFee);
    assert.equal(liveFee.semester, 5);
    assert.deepEqual(liveFee.semesters, [5]);
    assert.equal(liveFee.semesterSource, 'allocation');
    assert.ok(histFee);
    assert.equal(histFee.semester, 3);
    assert.deepEqual(histFee.semesters, [3]);
    assert.equal(histFee.semesterSource, 'inferred');

    // BBA cleanup on existing notifications
    assert.equal(data.cleanedBbaCount, 1);
    assert.ok(!/bba/i.test(data.cleanedNotifTitle));
    assert.ok(data.cleanedNotifTitle.includes('B.A.L.L.B'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Acknowledgement formatting helpers format Indian words, dynamic non-Combined titles, course/date/AY, and strip BBA', async () => {
  const {
    amountToIndianWords,
    deriveAckAcademicYear,
    formatAckCourseOnly,
    formatAckDate,
    getAcknowledgementReceiptTitle,
    stripBbaFromText,
  } = await import('../src/utils/acknowledgementFormat.ts');

  assert.equal(amountToIndianWords(1000), 'Rupees One Thousand Only');
  assert.equal(amountToIndianWords(1500.5), 'Rupees One Thousand Five Hundred and Fifty Paise Only');
  assert.equal(amountToIndianWords(0), 'Rupees Zero Only');

  assert.equal(
    getAcknowledgementReceiptTitle([{ semester: 3 }], []),
    'Semester 3 Examination Fee Receipt',
  );
  assert.ok(
    !getAcknowledgementReceiptTitle([{ semester: 3 }], []).includes('Combined'),
    'Single semester receipt must not say Combined',
  );
  assert.equal(
    getAcknowledgementReceiptTitle([{ semester: 5 }], [{ semester: 3 }]),
    'Regular & Supplementary Examination Fee Receipt',
  );

  assert.equal(formatAckCourseOnly('B.A. LL.B. (5-Year)'), 'BA.LL.B');
  assert.equal(formatAckCourseOnly('LL.B. (3-Year)'), 'LL.B');
  assert.equal(formatAckCourseOnly('BBA.LL.B. (5-Year)'), '—');

  assert.equal(deriveAckAcademicYear('Dec 2026', '', '2026-12-23T10:00:00.000Z'), '2026-27');
  assert.equal(deriveAckAcademicYear('May 2027', '', '2027-04-15T10:00:00.000Z'), '2026-27');
  assert.equal(deriveAckAcademicYear('', '', '2026-12-23T10:00:00.000Z'), '2026-27');
  assert.equal(formatAckDate('2026-12-23T10:00:00.000Z'), '23-12-2026');

  const cleaned = stripBbaFromText(
    'AKNU UG Professional Courses — 3 Years of L.L.B/ 5 Years of B.A.L.L.B and BBA/LLB III & V Semester End Examinations',
  );
  assert.ok(!/bba/i.test(cleaned));
  assert.ok(cleaned.includes('B.A.L.L.B'));
  assert.ok(cleaned.includes('III & V Semester'));
});

test('Seminar stays in 6th place even when Semester 5 has an optional paper', async () => {
  const { sortAckPapers } = await import('../src/utils/acknowledgementFormat.ts');
  const { buildCandidateListsForNotification, SUBJECT_CATALOG_SEED } = await import(
    '../src/utils/examLogic.ts'
  );

  // Even if stored acknowledgement JSON had SEM before 05A, sortAckPapers fixes it to 6th
  const unsorted = [
    { paperCode: 'LLB-S5-01', paperName: 'CPC', paperType: 'core' },
    { paperCode: 'LLB-S5-02', paperName: 'Crimes-II', paperType: 'core' },
    { paperCode: 'LLB-S5-03', paperName: 'Evidence', paperType: 'core' },
    { paperCode: 'LLB-S5-04', paperName: 'Insurance Law', paperType: 'core' },
    { paperCode: 'LLB-S5-SEM', paperName: 'Seminar & Clinical Legal Education', paperType: 'seminar_clinical' },
    { paperCode: 'LLB-S5-05A', paperName: 'Media Law including Right to Information', paperType: 'optional' },
  ];
  const sorted = sortAckPapers(unsorted);
  assert.deepEqual(
    sorted.map((p) => p.paperCode),
    ['LLB-S5-01', 'LLB-S5-02', 'LLB-S5-03', 'LLB-S5-04', 'LLB-S5-05A', 'LLB-S5-SEM'],
  );

  // Candidate generation for Sem 5 with session optional LLB-S5-05A also puts Seminar 6th
  const st = makeStudent('stu-249029700001', '249029700001', 'TEST STUDENT');
  const nowIso = '2026-12-23T10:00:00.000Z';
  const catalog = SUBJECT_CATALOG_SEED.map((s, idx) => ({
    ...s,
    id: `cat-${idx}`,
    createdAt: nowIso,
    updatedBy: 'test',
    updatedAt: nowIso,
  }));
  const lists = buildCandidateListsForNotification({
    notification: {
      id: 'notif-s5',
      reference: 'AKNU/S5/2026',
      title: 'AKNU LL.B. V Semester End Examinations — Dec 2026',
      sessionLabel: 'Dec 2026',
      semestersByProgramme: { LLB: [5], BALLB: [] },
      extraSupplementaryByProgramme: { LLB: [], BALLB: [] },
      optionalPapersByTarget: { 'LLB:5': 'LLB-S5-05A' },
      maxArrearYears: 3,
      maxArrearAttempts: 0,
      startDate: '2026-12-01',
      lastDateNoFine: '2026-12-15',
      lastDateWithFine: '2026-12-20',
      examStartDate: '2026-12-28',
      status: 'open',
      batchesAdvancedAt: '',
      sourceFileName: '',
      sourceMimeType: '',
      sourceFileSize: 0,
      hasFileCopy: false,
      feeSchedule: {
        id: 'fs-1',
        notificationId: 'notif-s5',
        regularFeePerSemester: 1000,
        supplementaryTier1Fee: 300,
        supplementaryTier2Fee: 600,
        supplementaryTier3PlusFee: 1000,
        supplementarySeminarFlatFee: 1000,
        improvementFee: null,
        otherFees: [],
        lateFeeTiers: [],
        updatedBy: 'test',
        updatedAt: nowIso,
      },
      createdBy: 'test',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    students: [st],
    results: [],
    catalog,
    optionalChoices: [],
    semesterOverrides: [],
    arrearAdjustments: [],
    batchProgress: [{
      id: 'bp-llb-2024',
      programme: 'LL.B. (3-Year)',
      courseKey: 'LLB',
      batch: '2024–27',
      currentSemester: 5,
      additionalSemesters: [],
      highestResultSemester: 4,
      studentCount: 1,
      confirmed: true,
      updatedBy: 'test',
      updatedAt: nowIso,
      history: [],
    }],
  });
  assert.equal(lists.regular.length, 1);
  assert.deepEqual(
    lists.regular[0].papers.map((p) => p.paperCode),
    ['LLB-S5-01', 'LLB-S5-02', 'LLB-S5-03', 'LLB-S5-04', 'LLB-S5-05A', 'LLB-S5-SEM'],
  );
});

