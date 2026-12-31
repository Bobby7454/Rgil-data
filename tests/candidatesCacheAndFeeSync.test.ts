import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { foldAknuRowsToPapers, normalizeResultDateIso } from '../src/data/aknuCatalog.ts';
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
    assert.equal(data.candsDelta.body.changedRegular[0].registrationStatus, 'Acknowledged');
    assert.equal(data.candsDelta.body.changedRegular[0].feePaid, 1000);

    assert.equal(data.candsAfterLive.status, 200);
    assert.equal(data.candsAfterLive.body.unchanged, undefined);
    assert.notEqual(data.candsAfterLive.body.cacheVersion, data.cands1.body.cacheVersion);
    assert.equal(data.candsAfterLive.body.regular[0].registrationStatus, 'Acknowledged');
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

test('Acknowledgement headings follow exact course/semester/type/month-year format without duplicate Dec 2026', async () => {
  const {
    buildExamAcknowledgementHeading,
    buildRevaluationAcknowledgementHeading,
  } = await import('../src/utils/acknowledgementFormat.ts');

  const decNotif = {
    sessionLabel: 'Dec 2026',
    title: 'AKNU UG Professional Courses — III & V Semester End Examinations (Dec 2026)',
    examStartDate: '2026-12-28',
  };

  assert.equal(
    buildExamAcknowledgementHeading({
      course: 'LL.B. (3-Year)',
      regularSemesters: [3],
      supplementarySemesters: [],
      notification: decNotif,
    }),
    'AKNU UG Professional Courses — 3 Years of LL.B III Semester End Examinations (Regular) December - 2026',
  );

  assert.equal(
    buildExamAcknowledgementHeading({
      course: 'LL.B. (3-Year)',
      regularSemesters: [5],
      supplementarySemesters: [3],
      notification: decNotif,
    }),
    'AKNU UG Professional Courses — 3 Years of LL.B III & V Semester End Examinations (Regular & Backlog) December - 2026',
  );

  assert.equal(
    buildExamAcknowledgementHeading({
      course: 'B.A. LL.B. (5-Year)',
      regularSemesters: [],
      supplementarySemesters: [3, 5],
      notification: decNotif,
    }),
    'AKNU UG Professional Courses — 5 Years of B.A. LL.B III & V Semester End Examinations (Backlog) December - 2026',
  );

  const mayNotif = {
    sessionLabel: 'May 2027',
    title: 'AKNU UG Professional Courses — II & IV Semester End Examinations',
    examStartDate: '2027-05-12',
  };
  assert.equal(
    buildExamAcknowledgementHeading({
      course: 'B.A. LL.B. (5-Year)',
      regularSemesters: [4],
      supplementarySemesters: [],
      notification: mayNotif,
    }),
    'AKNU UG Professional Courses — 5 Years of B.A. LL.B IV Semester End Examinations (Regular) May - 2027',
  );

  assert.equal(
    buildRevaluationAcknowledgementHeading({
      course: 'LL.B. (3-Year)',
      semesters: [3, 5],
      notification: decNotif,
    }),
    'AKNU UG Professional Courses — 3 Years of LL.B III & V Semester Revaluation December - 2026',
  );
});

test('Revaluation enforces results-release gate, flat ₹1000/subject fee, RGIL/RV acknowledgement & /verify, and strict isolation from Regular/Supp ledger', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-reval-iso-'));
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
       VALUES ('bp_rv_1', 'LL.B. (3-Year)', 'LLB', '2024–27', 5, 1, 'admin', ?)`,
    ).run(now);

    const s1 = makeStudent('stu_rv_01', '249029700077', 'Reval Test Student');
    raw.prepare(
      `INSERT INTO students (id, reg_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, 'usr_admin', ?, ?)`,
    ).run(s1.id, s1.regNo, s1.course, s1.batch, s1.status, JSON.stringify(s1), now, now);
    raw.close();

    const probeCode = `
      import express from 'express';
      import { db } from './server/db.ts';
      import { registerExamFeeRoutes } from './server/examFees.ts';
      import { registerExamNotificationRoutes } from './server/examNotifications.ts';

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
          const text = await r.text();
          let body = text;
          try { body = JSON.parse(text); } catch {}
          return { status: r.status, body };
        };
        try {
          const createNotif = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'ANUR/2026/RV',
              title: 'AKNU Reval Isolation Test Dec 2026',
              sessionLabel: 'Dec 2026',
              semestersByProgramme: { LLB: [3, 5], BALLB: [] },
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

          // 1. Revaluation must be blocked BEFORE results are released
          const examsBefore = await j('/api/revaluation/exams');
          const applyBefore = await j('/api/revaluation/' + notifId + '/applications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              studentId: 'stu_rv_01',
              selectedPapers: [
                { semester: 3, paperCode: 'LLB-S3-01', paperName: 'Property Law' },
                { semester: 3, paperCode: 'LLB-S3-02', paperName: 'Labour Law-I' },
              ],
            }),
          });

          // 2. Release Sem 3 results by adding an exam schedule row with Results Declared and a Sem 3 Fail result
          const nowIso = new Date().toISOString();
          db.prepare(
            "INSERT INTO results (id, student_id, reg_no, semester, paper_code, status, data_json, owner_id, created_at, updated_at) VALUES (?, ?, ?, 3, ?, 'Fail', ?, 'usr_admin', ?, ?)",
          ).run(
            'res_rv_1',
            'stu_rv_01',
            '249029700077',
            'LLB-S3-01',
            JSON.stringify({
              id: 'res_rv_1',
              studentId: 'stu_rv_01',
              regNo: '249029700077',
              studentName: 'Reval Test Student',
              course: 'LL.B. (3-Year)',
              batch: '2024–27',
              semester: 3,
              paperCode: 'LLB-S3-01',
              subject: 'Property Law',
              internalMarks: 15,
              externalMarks: 18,
              totalMarks: 33,
              grade: 'F',
              credits: 0,
              clearedThrough: 'Regular · Dec 2026',
              history: 'F (Reg)',
              status: 'Fail',
            }),
            nowIso,
            nowIso,
          );
          db.prepare(
            "INSERT INTO exam_schedules (id, course, batch, semester, title, academic_year, exam_session, exam_time, first_exam_date, last_exam_date, result_declaration_date, status, created_by, created_at, updated_at) VALUES (?, ?, ?, 3, ?, '2026-27', 'Dec 2026', '2-5 PM', ?, ?, ?, 'Results Declared', 'admin', ?, ?)",
          ).run('tt_rv_1', 'LL.B. (3-Year)', '2024–27', 'Sem 3 TT', ${JSON.stringify(windowStartIso)}, ${JSON.stringify(todayIso)}, ${JSON.stringify(todayIso)}, nowIso, nowIso);

          const examsAfter = await j('/api/revaluation/exams');

          // 3. Apply for 2 Sem 3 subjects => feeDue = 2000 (₹1000 * 2)
          const applyAfter = await j('/api/revaluation/' + notifId + '/applications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              studentId: 'stu_rv_01',
              selectedPapers: [
                { semester: 3, paperCode: 'LLB-S3-01', paperName: 'Property Law' },
                { semester: 3, paperCode: 'LLB-S3-02', paperName: 'Labour Law-I' },
              ],
            }),
          });

          // 4. Push Revaluation Fee counter receipt via POST /api/exam-fees
          const pushRevalFee = await j('/api/exam-fees', {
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
                receipt_id: 'RV-9201',
                receipt_no: 'OFF-COUNTER1-261224-001',
                receipt_date: ${JSON.stringify(todayIso)},
                counter: 'Counter 1',
                payment_mode: 'UPI',
                payment_ref: 'TXNRV9201',
                academic_year: '2026-27',
                student_name: 'Reval Test Student',
                roll_no: '249029700077',
                father_name: 'Father Test',
                course: 'LL.B. (3-Year)',
                batch: '2024-27',
                fee_student_id: '9002',
                fee_head: 'Revaluation Fee',
                fee_type: 'Revaluation',
                amount: 2000,
                capture: 'live',
              }],
            }),
          });

          // 5. Check Regular/Supp Exam Fee Ledger & Summary isolation
          const examLedgerDefault = await j('/api/exam-fees');
          const examLedgerSummary = await j('/api/exam-fees/summary');
          const examLedgerReval = await j('/api/exam-fees?fee_type=Revaluation');
          const regCandidates = await j('/api/exam-notifications/' + notifId + '/candidates');
          const revalDashAfterFee = await j('/api/revaluation/' + notifId);

          // 6. Issue Revaluation Acknowledgement + verify via /verify?ack=...
          const appId = applyAfter.body.application.id;
          const issueAck = await j('/api/revaluation/' + notifId + '/acknowledgements/issue', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ applicationId: appId }),
          });
          const ackNo = issueAck.body.acknowledgement?.acknowledgementNo || '';
          const verifyPage = await j('/verify?ack=' + encodeURIComponent(ackNo));

          console.log(JSON.stringify({
            examsBefore,
            applyBefore,
            examsAfter,
            applyAfter,
            pushRevalFee,
            examLedgerDefaultCount: examLedgerDefault.body.items?.length ?? -1,
            examLedgerSummaryTotal: examLedgerSummary.body?.totalAmount ?? examLedgerSummary.body?.summary?.totalAmount ?? -1,
            examLedgerRevalCount: examLedgerReval.body.items?.length ?? -1,
            regCombinedCount: regCandidates.body.combined?.length ?? 0,
            regCandidateFeePaid: (regCandidates.body.combined || []).reduce((s, c) => s + Number(c.feePaid || 0), 0),
            regCandidateStatus: regCandidates.body.combined?.[0]?.overallStatus ?? '',
            revalDashStatus: revalDashAfterFee.body.dashboard?.applications?.[0]?.status ?? '',
            revalDashPaid: revalDashAfterFee.body.dashboard?.applications?.[0]?.feePaid ?? -1,
            issueAck,
            verifyStatus: verifyPage.status,
            verifyBody: String(verifyPage.body),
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

    // Results-release gating
    assert.equal(data.examsBefore.body.exams[0].resultsReleased, false);
    assert.equal(data.applyBefore.status, 400);
    assert.match(String(data.applyBefore.body.error || ''), /result/i);

    assert.equal(data.examsAfter.body.exams[0].resultsReleased, true);
    assert.equal(data.applyAfter.status, 200);
    assert.equal(data.applyAfter.body.application.subjectCount, 2);
    assert.equal(data.applyAfter.body.application.feePerSubject, 1000);
    assert.equal(data.applyAfter.body.application.feeDue, 2000);

    // Revaluation Fee ingest & strict isolation
    assert.equal(data.pushRevalFee.status, 200);
    assert.equal(data.pushRevalFee.body.upserted, 1);
    assert.equal(data.examLedgerDefaultCount, 0);
    assert.equal(data.examLedgerSummaryTotal, 0);
    assert.equal(data.examLedgerRevalCount, 1);
    assert.ok(data.regCombinedCount >= 1);
    assert.equal(data.regCandidateFeePaid, 0);
    assert.notEqual(data.regCandidateStatus, 'Paid');

    // Revaluation auto-matched payment + ack + /verify
    assert.equal(data.revalDashStatus, 'Paid');
    assert.equal(data.revalDashPaid, 2000);
    assert.equal(data.issueAck.status, 201);
    assert.match(data.issueAck.body.acknowledgement.acknowledgementNo, /^RGIL\/RV\//);
    assert.equal(data.issueAck.body.acknowledgement.totalFeePaid, 2000);
    assert.equal(data.verifyStatus, 200);
    assert.ok(data.verifyBody.includes(data.issueAck.body.acknowledgement.acknowledgementNo));
    assert.ok(data.verifyBody.includes('Revaluation'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AKNU batch.resultDate ISO timestamps are preserved into resultDate for Pass and Fail/AB papers and trigger backfill updates', () => {
  assert.equal(normalizeResultDateIso('2026-03-18T18:30:00.000Z'), '2026-03-19');
  assert.equal(normalizeResultDateIso('2026-12-24'), '2026-12-24');
  assert.equal(normalizeResultDateIso('24-12-2026'), '2026-12-24');
  assert.equal(normalizeResultDateIso('24 Dec 2026'), '2026-12-24');

  const firstFold = foldAknuRowsToPapers(
    'stu_aknu_1',
    '249029700011',
    'Aknu Date Student',
    'LL.B. (3-Year)',
    '2024–27',
    [
      {
        semester: 3,
        order: 1,
        subjectName: 'Property Laws including Transfer of Property Act and Easements Act',
        session: 'Dec 2026',
        grade: 'A',
        date: '2027-02-14T18:30:00.000Z',
        title: 'LL.B. III Semester Regular',
        group: 'REG',
      },
      {
        semester: 3,
        order: 2,
        subjectName: 'Labour and Industrial Law-I',
        session: 'Dec 2026',
        grade: 'F',
        date: '2027-02-14T18:30:00.000Z',
        title: 'LL.B. III Semester Regular',
        group: 'REG',
      },
    ],
  );
  assert.equal(firstFold.added, 2);
  assert.equal(firstFold.papers[0].resultDate, '2027-02-15');
  assert.equal(firstFold.papers[1].status, 'Fail');
  assert.equal(firstFold.papers[1].resultDate, '2027-02-15');

  // Re-syncing when existing stored papers lack resultDate must count as updated
  const withoutResultDate = firstFold.papers.map(({ resultDate: _drop, ...rest }) => rest);
  const backfillFold = foldAknuRowsToPapers(
    'stu_aknu_1',
    '249029700011',
    'Aknu Date Student',
    'LL.B. (3-Year)',
    '2024–27',
    [
      {
        semester: 3,
        order: 1,
        subjectName: 'Property Laws including Transfer of Property Act and Easements Act',
        session: 'Dec 2026',
        grade: 'A',
        date: '15-02-2027',
        title: 'LL.B. III Semester Regular',
        group: 'REG',
      },
      {
        semester: 3,
        order: 2,
        subjectName: 'Labour and Industrial Law-I',
        session: 'Dec 2026',
        grade: 'F',
        date: '15-02-2027',
        title: 'LL.B. III Semester Regular',
        group: 'REG',
      },
    ],
    withoutResultDate,
  );
  assert.equal(backfillFold.updated, 2);
  assert.equal(backfillFold.papers[0].resultDate, '2027-02-15');
  assert.equal(backfillFold.papers[1].resultDate, '2027-02-15');
});

test('Pre-exam notification never triggers premature Results Released (even with closed status, older timetables, or matching session text)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-premature-rel-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');

  const today = new Date();
  const addDaysIso = (d: number) => new Date(today.getTime() + d * 86_400_000).toISOString().slice(0, 10);
  const yesterdayIso = addDaysIso(-1);
  const pastFirstExamIso = addDaysIso(-25);
  const futureExamStartIso = addDaysIso(27);
  const futureEndIso = addDaysIso(8);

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
    `);

    const now = new Date().toISOString();
    const s1 = makeStudent('stu_pre_01', '249029700055', 'Pre Exam Student');
    raw.prepare(
      `INSERT INTO students (id, reg_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, 'usr_admin', ?, ?)`,
    ).run(s1.id, s1.regNo, s1.course, s1.batch, s1.status, JSON.stringify(s1), now, now);

    // Pre-existing older result row mentioning Dec 2026 in clearedDate/session
    raw.prepare(
      `INSERT INTO results (id, student_id, reg_no, semester, paper_code, status, data_json, owner_id, created_at, updated_at)
       VALUES ('res_pre_1', 'stu_pre_01', '249029700055', 3, 'LLB-S3-01', 'Fail', ?, 'usr_admin', ?, ?)`,
    ).run(
      JSON.stringify({
        id: 'res_pre_1',
        studentId: 'stu_pre_01',
        regNo: '249029700055',
        studentName: 'Pre Exam Student',
        course: 'LL.B. (3-Year)',
        batch: '2024–27',
        semester: 3,
        session: 'Dec 2026',
        paperCode: 'LLB-S3-01',
        subject: 'Property Law',
        grade: 'F',
        status: 'Fail',
        clearedDate: 'Dec 2026',
        resultDate: pastFirstExamIso,
      }),
      now,
      now,
    );
    raw.close();

    const probeCode = `
      import express from 'express';
      import { db } from './server/db.ts';
      import { registerExamNotificationRoutes } from './server/examNotifications.ts';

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
      });

      const srv = app.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const j = async (url, opts) => {
          const r = await fetch(base + url, opts);
          return { status: r.status, body: await r.json() };
        };
        try {
          const created = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'No.ANUR./UG Prof. Courses/Notification/III & V Semester/2026',
              title: 'AKNU UG Professional Courses — 3 Years of L.L.B/ 5 Years of B.A.L.L.B III & V Semester End Examinations (Regular & Backlog) December - 2026',
              sessionLabel: 'Dec 2026',
              semestersByProgramme: { LLB: [3, 5], BALLB: [3, 5] },
              optionalPapersByTarget: { 'LLB:5': 'LLB-S5-05A' },
              confirmOptionalPapers: true,
              status: 'closed',
              applyFrom: ${JSON.stringify(yesterdayIso)},
              startDate: ${JSON.stringify(yesterdayIso)},
              lastDateNoFine: ${JSON.stringify(futureEndIso)},
              lastDateWithFine: ${JSON.stringify(futureEndIso)},
              examStartDate: ${JSON.stringify(futureExamStartIso)},
            }),
          });
          const notifId = created.body.notification.id;

          // Inject an older unlinked exam_schedule within 60 days prior (the old false-positive bug trigger)
          const nowIso = new Date().toISOString();
          db.prepare(
            "INSERT INTO exam_schedules (id, course, batch, semester, title, academic_year, exam_session, exam_time, first_exam_date, last_exam_date, result_declaration_date, status, created_by, created_at, updated_at) VALUES ('tt_old_1', 'LL.B. (3-Year)', '2024–27', 3, 'Old Sem 3 TT', '2026-27', 'Dec 2026', '2-5 PM', ?, ?, ?, 'Results Declared', 'admin', ?, ?)",
          ).run(${JSON.stringify(pastFirstExamIso)}, ${JSON.stringify(yesterdayIso)}, ${JSON.stringify(yesterdayIso)}, nowIso, nowIso);

          const exams = await j('/api/revaluation/exams');
          const applyRes = await j('/api/revaluation/' + notifId + '/applications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              studentId: 'stu_pre_01',
              selectedPapers: [{ semester: 3, paperCode: 'LLB-S3-01', paperName: 'Property Law' }],
            }),
          });
          console.log(JSON.stringify({ exams: exams.body.exams[0], applyStatus: applyRes.status, applyBody: applyRes.body }));
        } finally {
          srv.close();
        }
      });
    `;

    const out = execFileSync('npx', ['tsx', '--input-type=module', '-e', probeCode], {
      cwd: process.cwd(),
      env: { ...process.env, DB_PATH: dbPath },
      encoding: 'utf8',
    });
    const data = JSON.parse(out.trim().split('\n').pop()!);
    assert.equal(data.exams.resultsReleased, false);
    assert.equal(data.exams.acceptingApplications, false);
    assert.equal(data.exams.releasedSemestersByProgramme.LLB.length, 0);
    assert.equal(data.applyStatus, 400);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Exact 15-day Revaluation rule: opens on result release date through releaseDate + 15 days, rejects day 16+ receipts and out-of-window payments', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-reval-15d-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');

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
    `);

    const now = new Date().toISOString();
    const s1 = makeStudent('stu_15d_1', '249029700088', 'Fifteen Day Student A');
    const s2 = makeStudent('stu_15d_2', '249029700089', 'Fifteen Day Student B');
    const insStu = raw.prepare(
      `INSERT INTO students (id, reg_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, 'usr_admin', ?, ?)`,
    );
    insStu.run(s1.id, s1.regNo, s1.course, s1.batch, s1.status, JSON.stringify(s1), now, now);
    insStu.run(s2.id, s2.regNo, s2.course, s2.batch, s2.status, JSON.stringify(s2), now, now);
    raw.close();

    // Fixed deterministic historical exam: exam started 2026-01-20, Sem 3 released 2026-02-01 => 15-day window [2026-02-01 .. 2026-02-16]
    // Inject timetable & result via probe so we can test evaluateNotificationResultsRelease at exact asOfDate boundaries AND receipt reconciliation on real dates
    const probeCode = `
      import express from 'express';
      import { db } from './server/db.ts';
      import { registerExamFeeRoutes } from './server/examFees.ts';
      import {
        evaluateNotificationResultsRelease,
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
      const verifyKey = (req) =>
        req.headers['x-api-key'] === 'test-secret-key'
          ? { ok: true }
          : { ok: false, status: 401, error: 'Invalid key' };

      registerExamNotificationRoutes({ app, requireAuth, requirePermission, extractClientIp: () => '127.0.0.1', verifyExamFeeApiKey: verifyKey });
      registerExamFeeRoutes({ app, requireAuth, requirePermission, extractClientIp: () => '127.0.0.1', verifyExamFeeApiKey: verifyKey });

      const srv = app.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const j = async (url, opts) => {
          const r = await fetch(base + url, opts);
          const text = await r.text();
          let body = text;
          try { body = JSON.parse(text); } catch {}
          return { status: r.status, body };
        };
        try {
          const created = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'ANUR/2026/15D',
              title: 'AKNU 15-Day Rule Test Jan 2026',
              sessionLabel: 'Jan 2026',
              semestersByProgramme: { LLB: [3], BALLB: [] },
              status: 'closed',
              applyFrom: '2026-01-01',
              startDate: '2026-01-01',
              lastDateNoFine: '2026-01-10',
              lastDateWithFine: '2026-01-12',
              examStartDate: '2026-01-20',
            }),
          });
          const notifId = created.body.notification.id;
          const notif = getExamNotificationById(notifId);

          // Simulate AKNU result fetched with resultDate = '2026-02-01'
          const nowIso = new Date().toISOString();
          db.prepare(
            "INSERT INTO results (id, student_id, reg_no, semester, paper_code, status, data_json, owner_id, created_at, updated_at) VALUES (?, ?, ?, 3, 'LLB-S3-01', 'Fail', ?, 'usr_admin', ?, ?)",
          ).run(
            'res_15d_1',
            'stu_15d_1',
            '249029700088',
            JSON.stringify({
              id: 'res_15d_1',
              studentId: 'stu_15d_1',
              regNo: '249029700088',
              studentName: 'Fifteen Day Student A',
              course: 'LL.B. (3-Year)',
              batch: '2024–27',
              semester: 3,
              session: 'Jan 2026',
              paperCode: 'LLB-S3-01',
              subject: 'Property Law',
              grade: 'F',
              status: 'Fail',
              resultDate: '2026-02-01',
            }),
            nowIso,
            nowIso,
          );

          const evalBeforeExam = evaluateNotificationResultsRelease(notif, '2026-01-19');
          const evalDay0 = evaluateNotificationResultsRelease(notif, '2026-02-01');
          const evalDay15 = evaluateNotificationResultsRelease(notif, '2026-02-16');
          const evalDay16 = evaluateNotificationResultsRelease(notif, '2026-02-17');

          // Now add a fresh result released 5 days ago so current-date endpoints have an OPEN 15-day window
          const d = new Date();
          const releaseOpenIso = new Date(d.getTime() - 5 * 86_400_000).toISOString().slice(0, 10);
          const validFeeDateIso = new Date(d.getTime() - 2 * 86_400_000).toISOString().slice(0, 10);
          const tooEarlyFeeDateIso = new Date(d.getTime() - 8 * 86_400_000).toISOString().slice(0, 10);
          const after15dFeeDateIso = new Date(d.getTime() + 12 * 86_400_000).toISOString().slice(0, 10);

          const openCreated = await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'ANUR/2026/LIVE-15D',
              title: 'AKNU Live 15-Day Window Test',
              sessionLabel: 'Dec 2026',
              semestersByProgramme: { LLB: [3], BALLB: [] },
              status: 'closed',
              applyFrom: new Date(d.getTime() - 40 * 86_400_000).toISOString().slice(0, 10),
              startDate: new Date(d.getTime() - 40 * 86_400_000).toISOString().slice(0, 10),
              lastDateNoFine: new Date(d.getTime() - 30 * 86_400_000).toISOString().slice(0, 10),
              lastDateWithFine: new Date(d.getTime() - 28 * 86_400_000).toISOString().slice(0, 10),
              examStartDate: new Date(d.getTime() - 20 * 86_400_000).toISOString().slice(0, 10),
            }),
          });
          const openNotifId = openCreated.body.notification.id;
          db.prepare(
            "INSERT INTO results (id, student_id, reg_no, semester, paper_code, status, data_json, owner_id, created_at, updated_at) VALUES (?, ?, ?, 3, 'LLB-S3-01', 'Fail', ?, 'usr_admin', ?, ?)",
          ).run(
            'res_15d_live',
            'stu_15d_2',
            '249029700089',
            JSON.stringify({
              id: 'res_15d_live',
              studentId: 'stu_15d_2',
              regNo: '249029700089',
              studentName: 'Fifteen Day Student B',
              course: 'LL.B. (3-Year)',
              batch: '2024–27',
              semester: 3,
              session: 'Dec 2026',
              paperCode: 'LLB-S3-01',
              subject: 'Property Law',
              grade: 'F',
              status: 'Fail',
              resultDate: releaseOpenIso,
            }),
            nowIso,
            nowIso,
          );

          const appCreate = await j('/api/revaluation/' + openNotifId + '/applications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              studentId: 'stu_15d_2',
              selectedPapers: [{ semester: 3, paperCode: 'LLB-S3-01', paperName: 'Property Law' }],
            }),
          });
          const appId = appCreate.body.application.id;

          // Push 3 Revaluation receipts for student B: too early (-8d), day+17 (+12d > +10d), and valid (-2d within [releaseOpenIso, +15d])
          await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key', Origin: 'https://www.rgil.in' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [
                {
                  receipt_id: 'RV-EARLY',
                  receipt_no: 'OFF-EARLY-01',
                  receipt_date: tooEarlyFeeDateIso,
                  fee_head: 'Revaluation Fee',
                  fee_type: 'Revaluation',
                  amount: 1000,
                  roll_no: '249029700089',
                  student_name: 'Fifteen Day Student B',
                  course: 'LL.B. (3-Year)',
                  batch: '2024–27',
                },
                {
                  receipt_id: 'RV-LATE',
                  receipt_no: 'OFF-LATE-01',
                  receipt_date: after15dFeeDateIso,
                  fee_head: 'Revaluation Fee',
                  fee_type: 'Revaluation',
                  amount: 1000,
                  roll_no: '249029700089',
                  student_name: 'Fifteen Day Student B',
                  course: 'LL.B. (3-Year)',
                  batch: '2024–27',
                },
              ],
            }),
          });

          const dashBeforeValid = await j('/api/revaluation/' + openNotifId);
          const lateFeeRow = db.prepare("SELECT id FROM exam_fees WHERE receipt_id = 'RV-LATE'").get();
          const manualAttachLate = await j('/api/revaluation/' + openNotifId + '/payments/attach', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ applicationId: appId, examFeeId: lateFeeRow.id, reason: 'Try out of window attach' }),
          });

          // Now push valid in-window receipt even while parent notification status is 'closed'
          await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key', Origin: 'https://www.rgil.in' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: 'RV-VALID',
                receipt_no: 'OFF-VALID-01',
                receipt_date: validFeeDateIso,
                fee_head: 'Revaluation Fee',
                fee_type: 'Revaluation',
                amount: 1000,
                roll_no: '249029700089',
                student_name: 'Fifteen Day Student B',
                course: 'LL.B. (3-Year)',
                batch: '2024–27',
              }],
            }),
          });

          const dashAfterValid = await j('/api/revaluation/' + openNotifId);
          console.log(JSON.stringify({
            evalBeforeExam,
            evalDay0,
            evalDay15,
            evalDay16,
            dashBeforePaid: dashBeforeValid.body.dashboard.applications[0].feePaid,
            manualAttachLateStatus: manualAttachLate.status,
            manualAttachLateErr: manualAttachLate.body.error || '',
            dashAfterPaid: dashAfterValid.body.dashboard.applications[0].feePaid,
            dashAfterStatus: dashAfterValid.body.dashboard.applications[0].status,
            dashAfterReceipt: dashAfterValid.body.dashboard.applications[0].receiptNos[0] || '',
          }));
        } finally {
          srv.close();
        }
      });
    `;

    const out = execFileSync('npx', ['tsx', '--input-type=module', '-e', probeCode], {
      cwd: process.cwd(),
      env: { ...process.env, DB_PATH: dbPath },
      encoding: 'utf8',
    });
    const data = JSON.parse(out.trim().split('\n').pop()!);

    // Before examStartDate => blocked
    assert.equal(data.evalBeforeExam.resultsReleased, false);
    assert.equal(data.evalBeforeExam.acceptingApplications, false);

    // Release day D (2026-02-01) => open, 15 days left, ends 2026-02-16
    assert.equal(data.evalDay0.resultsReleased, true);
    assert.equal(data.evalDay0.acceptingApplications, true);
    assert.equal(data.evalDay0.semesterWindows[0].releaseDate, '2026-02-01');
    assert.equal(data.evalDay0.semesterWindows[0].revaluationEndDate, '2026-02-16');
    assert.equal(data.evalDay0.semesterWindows[0].windowStatus, 'Open');
    assert.equal(data.evalDay0.semesterWindows[0].daysRemaining, 15);

    // Day D + 15 (2026-02-16) => still Open (0d left)
    assert.equal(data.evalDay15.acceptingApplications, true);
    assert.equal(data.evalDay15.semesterWindows[0].windowStatus, 'Open');
    assert.equal(data.evalDay15.semesterWindows[0].daysRemaining, 0);

    // Day D + 16 (2026-02-17) => Expired (not accepting new applications)
    assert.equal(data.evalDay16.resultsReleased, true);
    assert.equal(data.evalDay16.acceptingApplications, false);
    assert.equal(data.evalDay16.semesterWindows[0].windowStatus, 'Expired');
    assert.equal(data.evalDay16.semesterWindows[0].daysRemaining, -1);

    // Out-of-window Revaluation Fee receipts rejected; in-window receipt auto-matches even on closed notification
    assert.equal(data.dashBeforePaid, 0);
    assert.equal(data.manualAttachLateStatus, 400);
    assert.match(data.manualAttachLateErr, /15-day revaluation window/i);
    assert.equal(data.dashAfterPaid, 1000);
    assert.equal(data.dashAfterStatus, 'Paid');
    assert.equal(data.dashAfterReceipt, 'OFF-VALID-01');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Auto-detects 15-day Revaluation session from AKNU results even with zero prior Exam Notifications or Timetables', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-reval-auto-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');

  const istTodayStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const istBaseMs = Date.parse(`${istTodayStr}T00:00:00Z`);
  const addDaysIso = (d: number) => new Date(istBaseMs + d * 86_400_000).toISOString().slice(0, 10);
  const recentReleaseIso = addDaysIso(-3);
  const paymentTodayIso = addDaysIso(0);
  const ancientReleaseIso = addDaysIso(-220);
  const futureExamStartIso = addDaysIso(27);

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
    `);

    const now = new Date().toISOString();
    const s1 = makeStudent('stu_auto_1', '259029700025', 'New Deploy Student');
    raw.prepare(
      `INSERT INTO students (id, reg_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, 'usr_admin', ?, ?)`,
    ).run(s1.id, s1.regNo, s1.course, s1.batch, s1.status, JSON.stringify(s1), now, now);

    // Insert 1 ancient historical Sem 1 result (>200 days old) and 1 newly released Sem 2 result (3 days ago)
    const insRes = raw.prepare(
      `INSERT INTO results (id, student_id, reg_no, semester, paper_code, status, data_json, owner_id, created_at, updated_at)
       VALUES (?, 'stu_auto_1', '259029700025', ?, ?, 'Fail', ?, 'usr_admin', ?, ?)`,
    );
    insRes.run(
      'res_old_sem1',
      1,
      'LLB-S1-01',
      JSON.stringify({
        id: 'res_old_sem1',
        studentId: 'stu_auto_1',
        regNo: '259029700025',
        studentName: 'New Deploy Student',
        course: 'LL.B. (3-Year)',
        batch: '2025–28',
        semester: 1,
        session: 'Jan 2026',
        paperCode: 'LLB-S1-01',
        subject: 'Contracts-I',
        grade: 'F',
        status: 'Fail',
        resultDate: ancientReleaseIso,
      }),
      now,
      now,
    );
    insRes.run(
      'res_new_sem2',
      2,
      'LLB-S2-01',
      JSON.stringify({
        id: 'res_new_sem2',
        studentId: 'stu_auto_1',
        regNo: '259029700025',
        studentName: 'New Deploy Student',
        course: 'LL.B. (3-Year)',
        batch: '2025–28',
        semester: 2,
        session: 'Aug 2026',
        paperCode: 'LLB-S2-01',
        subject: 'Contracts-II',
        grade: 'F',
        status: 'Fail',
        resultDate: recentReleaseIso,
      }),
      now,
      now,
    );
    raw.close();

    const probeCode = `
      import express from 'express';
      import { db } from './server/db.ts';
      import { registerExamFeeRoutes } from './server/examFees.ts';
      import { registerExamNotificationRoutes } from './server/examNotifications.ts';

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
      const verifyKey = (req) =>
        req.headers['x-api-key'] === 'test-secret-key'
          ? { ok: true }
          : { ok: false, status: 401, error: 'Invalid key' };

      registerExamNotificationRoutes({ app, requireAuth, requirePermission, extractClientIp: () => '127.0.0.1', verifyExamFeeApiKey: verifyKey });
      registerExamFeeRoutes({ app, requireAuth, requirePermission, extractClientIp: () => '127.0.0.1', verifyExamFeeApiKey: verifyKey });

      const srv = app.listen(0, '127.0.0.1', async () => {
        const base = 'http://127.0.0.1:' + srv.address().port;
        const j = async (url, opts) => {
          const r = await fetch(base + url, opts);
          const text = await r.text();
          let body = text;
          try { body = JSON.parse(text); } catch {}
          return { status: r.status, body };
        };
        try {
          // Only future Dec 2026 notification exists (no prior exam notification or timetable for Aug 2026 Sem 2)
          await j('/api/exam-notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reference: 'ANUR/2026/DEC-ONLY',
              title: 'AKNU UG Professional Courses — III & V Semester End Examinations December - 2026',
              sessionLabel: 'Dec 2026',
              semestersByProgramme: { LLB: [3, 5], BALLB: [3, 5] },
              optionalPapersByTarget: { 'LLB:5': 'LLB-S5-05A' },
              confirmOptionalPapers: true,
              status: 'closed',
              applyFrom: ${JSON.stringify(paymentTodayIso)},
              startDate: ${JSON.stringify(paymentTodayIso)},
              lastDateNoFine: ${JSON.stringify(addDaysIso(7))},
              lastDateWithFine: ${JSON.stringify(addDaysIso(8))},
              examStartDate: ${JSON.stringify(futureExamStartIso)},
            }),
          });

          const detect = await j('/api/revaluation/detect-from-results', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lookbackDays: 30 }),
          });
          const exams = await j('/api/revaluation/exams');
          const autoExam = exams.body.exams.find((e) => String(e.notification.reference || '').startsWith('AUTO-RV|'));
          const futureExam = exams.body.exams.find((e) => e.notification.reference === 'ANUR/2026/DEC-ONLY');

          const applyAuto = await j('/api/revaluation/' + autoExam.notification.id + '/applications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              studentId: 'stu_auto_1',
              selectedPapers: [{ semester: 2, paperCode: 'LLB-S2-01', paperName: 'Contracts-II' }],
            }),
          });

          await j('/api/exam-fees', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key', Origin: 'https://www.rgil.in' },
            body: JSON.stringify({
              source: 'fee-counter',
              capture: 'live',
              items: [{
                receipt_id: 'RV-AUTO-1',
                receipt_no: 'OFF-AUTO-01',
                receipt_date: ${JSON.stringify(paymentTodayIso)},
                fee_head: 'Revaluation Fee',
                fee_type: 'Revaluation',
                amount: 1000,
                roll_no: '259029700025',
                student_name: 'New Deploy Student',
                course: 'LL.B. (3-Year)',
                batch: '2025–28',
              }],
            }),
          });

          const dashAuto = await j('/api/revaluation/' + autoExam.notification.id);
          console.log(JSON.stringify({
            detect: detect.body,
            totalExams: exams.body.exams.length,
            autoExam,
            futureReleased: futureExam?.resultsReleased,
            applyStatus: applyAuto.status,
            dashStatus: dashAuto.body.dashboard.applications[0]?.status,
            dashPaid: dashAuto.body.dashboard.applications[0]?.feePaid,
          }));
        } finally {
          srv.close();
        }
      });
    `;

    const out = execFileSync('npx', ['tsx', '--input-type=module', '-e', probeCode], {
      cwd: process.cwd(),
      env: { ...process.env, DB_PATH: dbPath },
      encoding: 'utf8',
    });
    const data = JSON.parse(out.trim().split('\n').pop()!);

    assert.equal(data.detect.created, 1);
    assert.equal(data.totalExams, 2); // Only future Dec 2026 + recent Aug 2026 auto-RV (ancient Jan 2026 ignored)
    assert.equal(data.futureReleased, false);
    assert.equal(data.autoExam.resultsReleased, true);
    assert.equal(data.autoExam.acceptingApplications, true);
    assert.deepEqual(data.autoExam.openSemestersByProgramme.LLB, [2]);
    assert.equal(data.autoExam.semesterWindows[0].releaseDate, recentReleaseIso);
    assert.equal(data.autoExam.semesterWindows[0].daysRemaining, 12);
    assert.equal(data.applyStatus, 200);
    assert.equal(data.dashStatus, 'Paid');
    assert.equal(data.dashPaid, 1000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});




