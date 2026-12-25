import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('AutomationHub: auto-link waiting fees + 1-click undo, stale CGPA sync + undo, shared SQLite settings, and daily summary', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-automation-hub-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    const probeCode = `
      import { db } from './server/db.ts';
      import {
        autoLinkUnmatchedFeesToStudents,
        autoSyncStaleStudentClassifications,
        buildAndSaveDailySummary,
        getAutomationRunById,
        getAutomationSettings,
        listAutomationRuns,
        runWholeSoftwareAutoCheck,
        undoAutomationRun,
        updateAutomationSettings,
      } from './server/automationHub.ts';

      const now = '2026-12-24T10:00:00.000Z';
      const todayIso = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

      // 1. Insert a waiting unmatched fee receipt (before student exists)
      db.prepare(\`
        INSERT INTO exam_fees (
          id, receipt_id, receipt_no, receipt_date, academic_year,
          fee_head, fee_type, amount, payment_mode, payment_ref,
          counter, roll_no, student_name, father_name,
          course, batch, fee_student_id, matched_student_id, matched,
          source, capture, received_at, classification, timing_classification,
          historical_override, synced_at, created_at, updated_at
        ) VALUES (
          'fee_wait_1', 'OTH-9001', 'OTH-9001', ?, '2026-27',
          'Revaluation Fee', 'Revaluation', 1500, 'UPI', 'UTR-9001',
          'Main', '249029700099', 'TEST STUDENT', 'PARENT',
          '', '', '', '', 0,
          'fee-counter', 'live', ?, 'Unallocated', 'Live',
          0, ?, ?, ?
        )
      \`).run(todayIso, now, now, now, now);

      // 2. Now add matching student (with stale studentClass/percentage on purpose)
      const stuPayload = {
        id: 'stu_test_99',
        regNo: '249029700099',
        fullName: 'TEST STUDENT',
        course: 'LL.B. (3-Year)',
        batch: '2024–27',
        status: 'Provisional',
        cgpa: 7.5,
        percentage: 0,
        studentClass: 'Stale Class',
        semestersEntered: 2,
        totalSemesters: 6,
        arrearsCount: 0,
        apaarId: '',
        aadhaarMasked: '',
        mobile: '',
        deleted: false,
      };
      db.prepare(\`
        INSERT INTO students (id, reg_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
        VALUES ('stu_test_99', '249029700099', 'LL.B. (3-Year)', '2024–27', 'Provisional', 0, ?, 'usr_admin', ?, ?)
      \`).run(JSON.stringify(stuPayload), now, now);

      // 3. Auto-link waiting fee receipt
      const linkRes = autoLinkUnmatchedFeesToStudents({
        triggerSource: 'test_import',
        actorUsername: 'admin',
      });
      const feeAfterLink = db.prepare('SELECT matched, matched_student_id, course, batch FROM exam_fees WHERE id = ?').get('fee_wait_1');
      const linkRunDetail = linkRes.runId ? getAutomationRunById(linkRes.runId, true) : null;

      // 4. Undo the auto-link run and verify exact rollback
      const undoLinkRes = undoAutomationRun({
        runId: linkRes.runId,
        actorUsername: 'admin',
        reason: 'Test rollback',
      });
      const feeAfterUndo = db.prepare('SELECT matched, matched_student_id, course, batch FROM exam_fees WHERE id = ?').get('fee_wait_1');

      // 5. Test stale CGPA classification sync + undo
      const syncRes = autoSyncStaleStudentClassifications({
        triggerSource: 'test_manual',
        actorUsername: 'admin',
      });
      const stuAfterSyncRaw = db.prepare('SELECT data_json FROM students WHERE id = ?').get('stu_test_99');
      const stuAfterSync = JSON.parse(stuAfterSyncRaw.data_json);

      const undoSyncRes = undoAutomationRun({
        runId: syncRes.runId,
        actorUsername: 'admin',
        reason: 'Restore classification test',
      });
      const stuAfterUndoRaw = db.prepare('SELECT data_json FROM students WHERE id = ?').get('stu_test_99');
      const stuAfterUndo = JSON.parse(stuAfterUndoRaw.data_json);

      // 6. Test shared SQLite settings persistence
      const updatedSettings = updateAutomationSettings({
        prefs: { autoSyncStaleClassifications: false },
        scholarshipRules: { maxArrearsAllowed: 1, minCgpa: 6.0 },
        actorUsername: 'admin',
      });
      const readSettings = getAutomationSettings();

      // 7. Re-enable & run full auto-check + daily summary
      updateAutomationSettings({
        prefs: { autoLinkFeesOnStudentSave: true, autoSyncStaleClassifications: true, dailySummaryEnabled: true },
        actorUsername: 'admin',
      });
      const fullCheck = runWholeSoftwareAutoCheck({
        triggerSource: 'manual',
        actorUsername: 'admin',
      });
      const summary = buildAndSaveDailySummary('admin', false);
      const allRuns = listAutomationRuns(20);

      console.log(JSON.stringify({
        linkRes,
        feeAfterLink,
        linkRunDetail,
        undoLinkRes,
        feeAfterUndo,
        syncRes,
        stuAfterSync,
        undoSyncRes,
        stuAfterUndo,
        updatedSettings,
        readSettings,
        fullCheckLinked: fullCheck.linkedFees,
        fullCheckSynced: fullCheck.syncedClassifications,
        summaryFeeTodayTotal: summary.feeCounter.todayTotal,
        summaryFeeTodayCount: summary.feeCounter.todayCount,
        summaryActiveStudents: summary.studentsAndQuality.activeStudents,
        allRunsCount: allRuns.length,
      }));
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

    const parsed = JSON.parse(out.trim());

    assert.equal(parsed.linkRes.linkedCount, 1);
    assert.ok(parsed.linkRes.runId);
    assert.equal(parsed.feeAfterLink.matched, 1);
    assert.equal(parsed.feeAfterLink.matched_student_id, 'stu_test_99');
    assert.equal(parsed.linkRunDetail.items.length, 1);
    assert.equal(parsed.linkRunDetail.items[0].entityType, 'exam_fee');

    assert.equal(parsed.undoLinkRes.run.status, 'reverted');
    assert.equal(parsed.undoLinkRes.restoredCount, 1);
    assert.equal(parsed.feeAfterUndo.matched, 0);
    assert.equal(parsed.feeAfterUndo.matched_student_id, '');

    assert.equal(parsed.syncRes.updatedCount, 1);
    assert.equal(parsed.stuAfterSync.studentClass, 'Distinction');
    assert.equal(parsed.stuAfterSync.percentage, 75);

    assert.equal(parsed.undoSyncRes.run.status, 'reverted');
    assert.equal(parsed.stuAfterUndo.studentClass, 'Stale Class');
    assert.equal(parsed.stuAfterUndo.percentage, 0);

    assert.equal(parsed.readSettings.prefs.autoSyncStaleClassifications, false);
    assert.equal(parsed.readSettings.scholarshipRules.maxArrearsAllowed, 1);
    assert.equal(parsed.readSettings.scholarshipRules.minCgpa, 6.0);

    assert.equal(parsed.fullCheckLinked, 1);
    assert.equal(parsed.fullCheckSynced, 1);
    assert.equal(parsed.summaryFeeTodayCount, 1);
    assert.equal(parsed.summaryFeeTodayTotal, 1500);
    assert.equal(parsed.summaryActiveStudents, 1);
    assert.ok(parsed.allRunsCount >= 4);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Step 6 RV Outcome: getRevaluationDashboard compares Before RV snapshot against cleared Revaluation result', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-rv-outcome-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    const probeCode = `
      import { db } from './server/db.ts';
      import { getRevaluationDashboard } from './server/examNotifications.ts';

      const now = '2026-12-24T10:00:00.000Z';
      const todayIso = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

      db.prepare(\`
        INSERT INTO students (id, reg_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
        VALUES ('stu_rv', '249029700077', 'LL.B. (3-Year)', '2024–27', 'Provisional', 0, ?, 'usr_admin', ?, ?)
      \`).run(JSON.stringify({ id: 'stu_rv', regNo: '249029700077', fullName: 'RV STUDENT', course: 'LL.B. (3-Year)', batch: '2024–27' }), now, now);

      db.prepare(\`
        INSERT INTO exam_notifications (
          id, reference_no, title, session_label, semesters_by_programme_json,
          apply_from, start_date, last_date_no_fine, last_date_with_fine, status, created_by, created_at, updated_at
        ) VALUES ('notif_rv', 'ANUR-RV-1', 'LLB Sem 1', 'Dec 2026', '{"LLB":[1]}', ?, ?, ?, ?, 'open', 'admin', ?, ?)
      \`).run(todayIso, todayIso, todayIso, todayIso, now, now);

      db.prepare(\`
        INSERT INTO revaluation_applications (
          id, notification_id, student_id, roll_no, course, batch,
          semesters_json, selected_papers_json, subject_count, fee_per_subject,
          fee_due, fee_paid, status, created_by, created_at, updated_at
        ) VALUES (
          'rvapp_1', 'notif_rv', 'stu_rv', '249029700077', 'LL.B. (3-Year)', '2024–27',
          '[1]', ?, 1, 1000, 1000, 0, 'Applied', 'admin', ?, ?
        )
      \`).run(JSON.stringify([{ semester: 1, paperCode: 'LLB101', paperName: 'Law of Contract-I', grade: 'F', totalMarks: 32, status: 'Fail' }]), now, now);

      // Simulate AKNU Sync updating the student's result after Revaluation
      db.prepare(\`
        INSERT INTO results (id, student_id, reg_no, semester, paper_code, status, data_json, owner_id, created_at, updated_at)
        VALUES ('res_rv_1', 'stu_rv', '249029700077', 1, 'LLB101', 'Pass', ?, 'usr_admin', ?, ?)
      \`).run(JSON.stringify({
        paperCode: 'LLB101',
        subject: 'Law of Contract-I',
        grade: 'C',
        totalMarks: 52,
        status: 'Pass',
        clearedThrough: 'Revaluation',
        resultDate: todayIso,
      }), now, now);

      const dash = getRevaluationDashboard('notif_rv');
      const app = dash.applications[0];
      console.log(JSON.stringify({
        rvOutcomeSummary: app.rvOutcomeSummary,
        paper: app.selectedPapers[0],
        status: app.status,
      }));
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

    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.status, 'Applied');
    assert.equal(parsed.rvOutcomeSummary, 'Cleared');
    assert.equal(parsed.paper.grade, 'F');
    assert.equal(parsed.paper.currentGrade, 'C');
    assert.equal(parsed.paper.currentTotalMarks, 52);
    assert.equal(parsed.paper.outcomeStatus, 'Cleared via RV');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

