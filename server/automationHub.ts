import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DB_PATH_RESOLVED, db, runInTransaction, writeAuditLog } from './db.ts';
import {
  getRevaluationExamEligibilityList,
  reconcileAllOpenNotificationsForExamFees,
  reconcileOpenNotificationsForFeePush,
  reconcileRevaluationPaymentsForPush,
  refreshExamFeeClassifications,
} from './examNotifications.ts';
import { getLocalLlmConfig } from './localLlm.ts';
import { classifyStudentClass, courseKeyOf, normProgramme } from '../src/data/aknuCatalog.ts';
import { normalizeBatchLabel } from '../src/utils/examFeeNormalization.ts';
import type {
  AutomationPrefsConfig,
  AutomationRunItemRecord,
  AutomationRunRecord,
  AutomationSettingsPayload,
  DailySummaryReport,
  SharedScholarshipRulesConfig,
} from '../src/types/academic.ts';

import { reconcileWaitingAadhaarFeeReviews } from './studentIdentity.ts';

const DEFAULT_AUTOMATION_PREFS: AutomationPrefsConfig = {
  autoLinkFeesOnStudentSave: true,
  autoSyncStaleClassifications: true,
  dailySummaryEnabled: true,
  autoIssueAckWhenPaid: true,
  autoIssueAckEnabledSince: '',
  autoLinkNameThreshold: 0.85,
  walkinExactNameThreshold: 0.7,
  walkinConflictNameThreshold: 0.5,
  walkinTypoNameThreshold: 0.9,
  pendingRegNoMaxDays: 30,
  unmatchedWalkinMaxDays: 3,
};

const DEFAULT_SHARED_SCHOLARSHIP_RULES: SharedScholarshipRulesConfig = {
  eligibleCastes: ['SC', 'ST', 'BC-A', 'BC-B', 'BC-C', 'BC-D', 'BC-E', 'EBC', 'KAPU', 'MINORITY'],
  eligibleQuotas: ['Convener'],
  includeEwsSpecialCategory: true,
  maxArrearsAllowed: 2,
  minCgpa: 0,
  requireAadhaar: true,
  excludeDiscontinued: true,
};

function getTodayIsoIST(now = new Date()): string {
  const istMs = now.getTime() + 330 * 60_000;
  return new Date(istMs).toISOString().slice(0, 10);
}

function addIsoDays(iso: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return '';
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return dt.toISOString().slice(0, 10);
}

function daysBetweenIso(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso}T00:00:00Z`);
  const b = Date.parse(`${toIso}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

function cleanRollNo(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase();
}

function normalizeNameCmp(raw: unknown): string {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/* ─────────────────── Shared Settings (SQLite) ─────────────────── */

function sanitizePrefs(raw: Partial<AutomationPrefsConfig> | undefined): AutomationPrefsConfig {
  const rawThresh = Number(raw?.autoLinkNameThreshold);
  const autoLinkNameThreshold = Number.isFinite(rawThresh)
    ? Math.max(0.65, Math.min(0.98, Number(rawThresh.toFixed(2))))
    : DEFAULT_AUTOMATION_PREFS.autoLinkNameThreshold ?? 0.85;

  const rawWalkinExact = Number(raw?.walkinExactNameThreshold);
  const walkinExactNameThreshold = Number.isFinite(rawWalkinExact)
    ? Math.max(0.5, Math.min(0.98, Number(rawWalkinExact.toFixed(2))))
    : DEFAULT_AUTOMATION_PREFS.walkinExactNameThreshold ?? 0.7;

  const rawWalkinConflict = Number(raw?.walkinConflictNameThreshold);
  const walkinConflictNameThreshold = Number.isFinite(rawWalkinConflict)
    ? Math.max(0.2, Math.min(walkinExactNameThreshold, Number(rawWalkinConflict.toFixed(2))))
    : Math.min(walkinExactNameThreshold, DEFAULT_AUTOMATION_PREFS.walkinConflictNameThreshold ?? 0.5);

  const rawWalkinTypo = Number(raw?.walkinTypoNameThreshold);
  const walkinTypoNameThreshold = Number.isFinite(rawWalkinTypo)
    ? Math.max(0.65, Math.min(0.99, Number(rawWalkinTypo.toFixed(2))))
    : DEFAULT_AUTOMATION_PREFS.walkinTypoNameThreshold ?? 0.9;

  const rawPendingDays = Number(raw?.pendingRegNoMaxDays);
  const pendingRegNoMaxDays = Number.isFinite(rawPendingDays)
    ? Math.max(1, Math.min(365, Math.round(rawPendingDays)))
    : DEFAULT_AUTOMATION_PREFS.pendingRegNoMaxDays ?? 30;

  const rawWalkinDays = Number(raw?.unmatchedWalkinMaxDays);
  const unmatchedWalkinMaxDays = Number.isFinite(rawWalkinDays)
    ? Math.max(1, Math.min(90, Math.round(rawWalkinDays)))
    : DEFAULT_AUTOMATION_PREFS.unmatchedWalkinMaxDays ?? 3;

  const enabledSinceRaw =
    typeof raw?.autoIssueAckEnabledSince === 'string'
      ? raw.autoIssueAckEnabledSince.trim()
      : '';
  const autoIssueAckEnabledSince =
    enabledSinceRaw && Number.isFinite(Date.parse(enabledSinceRaw)) ? enabledSinceRaw : '';

  return {
    autoLinkFeesOnStudentSave:
      typeof raw?.autoLinkFeesOnStudentSave === 'boolean'
        ? raw.autoLinkFeesOnStudentSave
        : DEFAULT_AUTOMATION_PREFS.autoLinkFeesOnStudentSave,
    autoSyncStaleClassifications:
      typeof raw?.autoSyncStaleClassifications === 'boolean'
        ? raw.autoSyncStaleClassifications
        : DEFAULT_AUTOMATION_PREFS.autoSyncStaleClassifications,
    dailySummaryEnabled:
      typeof raw?.dailySummaryEnabled === 'boolean'
        ? raw.dailySummaryEnabled
        : DEFAULT_AUTOMATION_PREFS.dailySummaryEnabled,
    autoIssueAckWhenPaid:
      typeof raw?.autoIssueAckWhenPaid === 'boolean'
        ? raw.autoIssueAckWhenPaid
        : DEFAULT_AUTOMATION_PREFS.autoIssueAckWhenPaid,
    autoIssueAckEnabledSince: autoIssueAckEnabledSince || undefined,
    autoLinkNameThreshold,
    walkinExactNameThreshold,
    walkinConflictNameThreshold,
    walkinTypoNameThreshold,
    pendingRegNoMaxDays,
    unmatchedWalkinMaxDays,
  };
}

function sanitizeScholarshipRules(
  raw: Partial<SharedScholarshipRulesConfig> | undefined,
): SharedScholarshipRulesConfig {
  return {
    eligibleCastes: Array.isArray(raw?.eligibleCastes)
      ? raw!.eligibleCastes.map((x) => String(x).trim()).filter(Boolean)
      : [...DEFAULT_SHARED_SCHOLARSHIP_RULES.eligibleCastes],
    eligibleQuotas: Array.isArray(raw?.eligibleQuotas)
      ? raw!.eligibleQuotas.map((x) => String(x).trim()).filter(Boolean)
      : [...DEFAULT_SHARED_SCHOLARSHIP_RULES.eligibleQuotas],
    includeEwsSpecialCategory:
      typeof raw?.includeEwsSpecialCategory === 'boolean'
        ? raw.includeEwsSpecialCategory
        : DEFAULT_SHARED_SCHOLARSHIP_RULES.includeEwsSpecialCategory,
    maxArrearsAllowed:
      typeof raw?.maxArrearsAllowed === 'number' && Number.isFinite(raw.maxArrearsAllowed)
        ? raw.maxArrearsAllowed
        : DEFAULT_SHARED_SCHOLARSHIP_RULES.maxArrearsAllowed,
    minCgpa:
      typeof raw?.minCgpa === 'number' && Number.isFinite(raw.minCgpa)
        ? raw.minCgpa
        : DEFAULT_SHARED_SCHOLARSHIP_RULES.minCgpa,
    requireAadhaar:
      typeof raw?.requireAadhaar === 'boolean'
        ? raw.requireAadhaar
        : DEFAULT_SHARED_SCHOLARSHIP_RULES.requireAadhaar,
    excludeDiscontinued:
      typeof raw?.excludeDiscontinued === 'boolean'
        ? raw.excludeDiscontinued
        : DEFAULT_SHARED_SCHOLARSHIP_RULES.excludeDiscontinued,
  };
}

export function getAutomationSettings(): AutomationSettingsPayload {
  const rows = db
    .prepare('SELECT key, value_json, updated_by, updated_at FROM automation_settings')
    .all() as unknown as Array<{
    key: string;
    value_json: string;
    updated_by: string;
    updated_at: string;
  }>;

  let prefs = { ...DEFAULT_AUTOMATION_PREFS };
  let scholarshipRules = { ...DEFAULT_SHARED_SCHOLARSHIP_RULES };
  let latestUpdatedAt = '';
  let latestUpdatedBy = '';

  for (const r of rows) {
    if (r.key === 'prefs') {
      prefs = sanitizePrefs(safeParseJson<Partial<AutomationPrefsConfig>>(r.value_json, {}));
    } else if (r.key === 'scholarship_rules') {
      scholarshipRules = sanitizeScholarshipRules(
        safeParseJson<Partial<SharedScholarshipRulesConfig>>(r.value_json, {}),
      );
    }
    if (r.updated_at > latestUpdatedAt) {
      latestUpdatedAt = r.updated_at;
      latestUpdatedBy = r.updated_by;
    }
  }

  return {
    prefs,
    scholarshipRules,
    updatedAt: latestUpdatedAt || undefined,
    updatedBy: latestUpdatedBy || undefined,
  };
}

export function updateAutomationSettings(params: {
  prefs?: Partial<AutomationPrefsConfig>;
  scholarshipRules?: Partial<SharedScholarshipRulesConfig>;
  actorUsername: string;
  ipAddress?: string | null;
}): AutomationSettingsPayload {
  const current = getAutomationSettings();
  const nowIso = new Date().toISOString();
  const nextPrefs = params.prefs ? sanitizePrefs({ ...current.prefs, ...params.prefs }) : current.prefs;
  if (params.prefs && typeof params.prefs.autoIssueAckWhenPaid === 'boolean') {
    const wasEnabled = current.prefs.autoIssueAckWhenPaid !== false;
    const nowEnabled = nextPrefs.autoIssueAckWhenPaid !== false;
    if (!wasEnabled && nowEnabled) {
      nextPrefs.autoIssueAckEnabledSince = nowIso;
    } else if (nowEnabled && !nextPrefs.autoIssueAckEnabledSince && !params.prefs.autoIssueAckEnabledSince) {
      nextPrefs.autoIssueAckEnabledSince = nowIso;
    }
  } else if (nextPrefs.autoIssueAckWhenPaid !== false && !nextPrefs.autoIssueAckEnabledSince) {
    nextPrefs.autoIssueAckEnabledSince = current.prefs.autoIssueAckEnabledSince || nowIso;
  }
  const nextRules = params.scholarshipRules
    ? sanitizeScholarshipRules({ ...current.scholarshipRules, ...params.scholarshipRules })
    : current.scholarshipRules;
  runInTransaction(() => {
    const upsert = db.prepare(`
      INSERT INTO automation_settings (key, value_json, updated_by, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    `);
    upsert.run('prefs', JSON.stringify(nextPrefs), params.actorUsername, nowIso);
    upsert.run('scholarship_rules', JSON.stringify(nextRules), params.actorUsername, nowIso);

    writeAuditLog({
      actorUsername: params.actorUsername,
      actorRole: 'admin',
      action: 'AUTOMATION_SETTINGS_UPDATED',
      target: 'automation_settings',
      details: 'Updated shared automation toggles and/or scholarship eligibility rules.',
      before: current,
      after: { prefs: nextPrefs, scholarshipRules: nextRules },
      ipAddress: params.ipAddress ?? null,
    });
  });

  return getAutomationSettings();
}

/* ─────────────────── Action & Undo Journal ─────────────────── */

export interface AutomationRunItemInput {
  entityType: 'student' | 'exam_fee';
  entityId: string;
  entityLabel: string;
  actionLabel: string;
  beforeData: Record<string, unknown>;
  afterData: Record<string, unknown>;
}

export function recordAutomationRun(params: {
  jobKey: string;
  title: string;
  triggerSource: string;
  actorUsername: string;
  summary: string;
  items: AutomationRunItemInput[];
  ipAddress?: string | null;
}): AutomationRunRecord | null {
  if (!params.items || params.items.length === 0) return null;

  const runId = `auto_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();

  runInTransaction(() => {
    db.prepare(
      `INSERT INTO automation_runs (
        id, job_key, title, trigger_source, actor_username,
        status, summary, affected_count, created_at
      ) VALUES (?, ?, ?, ?, ?, 'applied', ?, ?, ?)`,
    ).run(
      runId,
      params.jobKey,
      params.title,
      params.triggerSource,
      params.actorUsername || 'system',
      params.summary,
      params.items.length,
      nowIso,
    );

    const insItem = db.prepare(
      `INSERT INTO automation_run_items (
        id, run_id, entity_type, entity_id, entity_label, action_label,
        before_json, after_json, reverted, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    );

    for (const item of params.items) {
      insItem.run(
        `ari_${crypto.randomUUID()}`,
        runId,
        item.entityType,
        item.entityId,
        item.entityLabel,
        item.actionLabel,
        JSON.stringify(item.beforeData),
        JSON.stringify(item.afterData),
        nowIso,
      );
    }

    writeAuditLog({
      actorUsername: params.actorUsername || 'system',
      actorRole: params.triggerSource === 'scheduler' ? 'system' : 'admin',
      action: 'AUTOMATION_RUN_APPLIED',
      target: runId,
      details: `${params.title} (${params.items.length} record(s)): ${params.summary}`,
      ipAddress: params.ipAddress ?? null,
    });
  });

  return getAutomationRunById(runId, false);
}

export function listAutomationRuns(limit = 30): AutomationRunRecord[] {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
  const rows = db
    .prepare(
      `SELECT id, job_key, title, trigger_source, actor_username, status, summary,
              affected_count, reverted_at, reverted_by, revert_reason, created_at
       FROM automation_runs
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(safeLimit) as unknown as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    jobKey: String(r.job_key),
    title: String(r.title),
    triggerSource: String(r.trigger_source),
    actorUsername: String(r.actor_username),
    status: String(r.status) as AutomationRunRecord['status'],
    summary: String(r.summary),
    affectedCount: Number(r.affected_count) || 0,
    revertedAt: r.reverted_at ? String(r.reverted_at) : null,
    revertedBy: String(r.reverted_by || ''),
    revertReason: String(r.revert_reason || ''),
    createdAt: String(r.created_at),
  }));
}

export function getAutomationRunById(
  runId: string,
  includeItems = true,
): AutomationRunRecord | null {
  const r = db
    .prepare(
      `SELECT id, job_key, title, trigger_source, actor_username, status, summary,
              affected_count, reverted_at, reverted_by, revert_reason, created_at
       FROM automation_runs
       WHERE id = ?`,
    )
    .get(runId) as unknown as Record<string, unknown> | undefined;

  if (!r) return null;

  let items: AutomationRunItemRecord[] | undefined;
  if (includeItems) {
    const itemRows = db
      .prepare(
        `SELECT id, run_id, entity_type, entity_id, entity_label, action_label,
                before_json, after_json, reverted, created_at
         FROM automation_run_items
         WHERE run_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(runId) as unknown as Array<Record<string, unknown>>;

    items = itemRows.map((it) => ({
      id: String(it.id),
      runId: String(it.run_id),
      entityType: String(it.entity_type) === 'exam_fee' ? 'exam_fee' : 'student',
      entityId: String(it.entity_id),
      entityLabel: String(it.entity_label),
      actionLabel: String(it.action_label),
      beforeData: safeParseJson<Record<string, unknown>>(String(it.before_json), {}),
      afterData: safeParseJson<Record<string, unknown>>(String(it.after_json), {}),
      reverted: Number(it.reverted) === 1,
      createdAt: String(it.created_at),
    }));
  }

  return {
    id: String(r.id),
    jobKey: String(r.job_key),
    title: String(r.title),
    triggerSource: String(r.trigger_source),
    actorUsername: String(r.actor_username),
    status: String(r.status) as AutomationRunRecord['status'],
    summary: String(r.summary),
    affectedCount: Number(r.affected_count) || 0,
    revertedAt: r.reverted_at ? String(r.reverted_at) : null,
    revertedBy: String(r.reverted_by || ''),
    revertReason: String(r.revert_reason || ''),
    createdAt: String(r.created_at),
    items,
  };
}

export function undoAutomationRun(params: {
  runId: string;
  actorUsername: string;
  reason?: string;
  ipAddress?: string | null;
}): { ok: true; run: AutomationRunRecord; restoredCount: number } {
  const run = getAutomationRunById(params.runId, true);
  if (!run) {
    throw new Error('NOT_FOUND: Automation run not found.');
  }
  if (run.status === 'reverted') {
    throw new Error('CONFLICT: This automation run was already undone.');
  }

  const items = (run.items || []).filter((it) => !it.reverted);
  const nowIso = new Date().toISOString();
  const cleanReason = String(params.reason || 'Undone by administrator').trim().slice(0, 240);
  const unlinkedFeeIds: string[] = [];

  runInTransaction(() => {
    const updStudent = db.prepare(`
      UPDATE students
      SET reg_no = ?, course = ?, batch = ?, status = ?, deleted = ?, data_json = ?, updated_at = ?
      WHERE id = ?
    `);
    const updFee = db.prepare(`
      UPDATE exam_fees
      SET matched_student_id = ?, matched = ?, course = ?, batch = ?, updated_at = ?
      WHERE id = ?
    `);
    const unlinkExamAlloc = db.prepare(`
      UPDATE exam_fee_allocations
      SET status = 'unlinked',
          unlink_reason = ?,
          unlinked_by = ?,
          unlinked_at = ?,
          updated_at = ?
      WHERE exam_fee_id = ? AND status = 'active'
    `);
    const unlinkRevalAlloc = db.prepare(`
      UPDATE revaluation_payment_allocations
      SET status = 'unlinked',
          unlink_reason = ?,
          unlinked_by = ?,
          unlinked_at = ?,
          updated_at = ?
      WHERE exam_fee_id = ? AND status = 'active'
    `);
    const markItemReverted = db.prepare(
      'UPDATE automation_run_items SET reverted = 1 WHERE id = ?',
    );

    for (const item of items) {
      if (item.entityType === 'student') {
        const prev = item.beforeData;
        if (prev && prev.id) {
          updStudent.run(
            prev.regNo ? String(prev.regNo) : null,
            String(prev.course || ''),
            String(prev.batch || ''),
            String(prev.status || 'Provisional'),
            prev.deleted ? 1 : 0,
            JSON.stringify(prev),
            nowIso,
            item.entityId,
          );
          markItemReverted.run(item.id);
        }
      } else if (item.entityType === 'exam_fee') {
        const prev = item.beforeData;
        updFee.run(
          String(prev.matched_student_id ?? ''),
          Number(prev.matched) ? 1 : 0,
          String(prev.course ?? ''),
          String(prev.batch ?? ''),
          nowIso,
          item.entityId,
        );
        unlinkExamAlloc.run(
          `Automation undo (${run.id}): ${cleanReason}`,
          params.actorUsername,
          nowIso,
          nowIso,
          item.entityId,
        );
        unlinkRevalAlloc.run(
          `Automation undo (${run.id}): ${cleanReason}`,
          params.actorUsername,
          nowIso,
          nowIso,
          item.entityId,
        );
        unlinkedFeeIds.push(item.entityId);
        markItemReverted.run(item.id);
      }
    }

    db.prepare(
      `UPDATE automation_runs
       SET status = 'reverted', reverted_at = ?, reverted_by = ?, revert_reason = ?
       WHERE id = ?`,
    ).run(nowIso, params.actorUsername, cleanReason, run.id);

    writeAuditLog({
      actorUsername: params.actorUsername,
      actorRole: 'admin',
      action: 'AUTOMATION_RUN_REVERTED',
      target: run.id,
      details: `Undid "${run.title}" (${items.length} item(s)): ${cleanReason}`,
      ipAddress: params.ipAddress ?? null,
    });
  });

  if (unlinkedFeeIds.length > 0) {
    try {
      reconcileAllOpenNotificationsForExamFees(params.actorUsername, { pruneOutOfWindow: false });
      refreshExamFeeClassifications(unlinkedFeeIds);
    } catch {
      // non-fatal post-undo reconciliation
    }
  }

  const updated = getAutomationRunById(run.id, true)!;
  return { ok: true, run: updated, restoredCount: items.length };
}

/* ─────────────────── Cross-Module Automations ─────────────────── */

/**
 * Links waiting unmatched exam/revaluation fee receipts (matched = 0)
 * when matching student register numbers now exist in `students`.
 * Logs every linked receipt with exact before/after snapshots for 1-click Undo.
 */
export function autoLinkUnmatchedFeesToStudents(params: {
  triggerSource: string;
  actorUsername: string;
  onlyRegNos?: string[];
  ipAddress?: string | null;
}): { linkedCount: number; runId: string | null } {
  const unmatchedRows = db
    .prepare(
      `SELECT id, receipt_no, roll_no, fee_head, fee_type, amount,
              matched_student_id, matched, course, batch
       FROM exam_fees
       WHERE deleted_at IS NULL AND matched = 0`,
    )
    .all() as unknown as Array<{
    id: string;
    receipt_no: string;
    roll_no: string;
    fee_head: string;
    fee_type: string;
    amount: number;
    matched_student_id: string;
    matched: number;
    course: string;
    batch: string;
  }>;

  if (unmatchedRows.length === 0) {
    return { linkedCount: 0, runId: null };
  }

  const regFilter =
    params.onlyRegNos && params.onlyRegNos.length > 0
      ? new Set(params.onlyRegNos.map(cleanRollNo).filter(Boolean))
      : null;

  const stuRows = db
    .prepare('SELECT id, reg_no, course, batch FROM students WHERE deleted = 0')
    .all() as unknown as Array<{ id: string; reg_no: string; course: string; batch: string }>;

  const stuByRoll = new Map<string, { id: string; regNo: string; course: string; batch: string }>();
  for (const s of stuRows) {
    const key = cleanRollNo(s.reg_no);
    if (key) {
      stuByRoll.set(key, { id: s.id, regNo: s.reg_no, course: s.course, batch: s.batch });
    }
  }

  const candidates: Array<{
    fee: (typeof unmatchedRows)[number];
    student: { id: string; regNo: string; course: string; batch: string };
    nextCourse: string;
    nextBatch: string;
  }> = [];

  for (const fee of unmatchedRows) {
    const rollKey = cleanRollNo(fee.roll_no);
    if (!rollKey) continue;
    if (regFilter && !regFilter.has(rollKey)) continue;
    const stu = stuByRoll.get(rollKey);
    if (!stu) continue;
    const nextCourse = normProgramme(stu.course, stu.regNo);
    const nextBatch = normalizeBatchLabel(stu.batch, nextCourse, stu.regNo);
    candidates.push({ fee, student: stu, nextCourse, nextBatch });
  }

  if (candidates.length === 0) {
    return { linkedCount: 0, runId: null };
  }

  const nowIso = new Date().toISOString();
  const journalItems: AutomationRunItemInput[] = [];
  const examFeeIds: string[] = [];
  const examStuIds: string[] = [];
  const revalFeeIds: string[] = [];
  const revalStuIds: string[] = [];
  let aadhaarLinked = 0;
  let runId: string | null = null;

  runInTransaction(() => {
    const updStmt = db.prepare(`
      UPDATE exam_fees
      SET matched_student_id = ?, matched = 1, course = ?, batch = ?, updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `);

    for (const c of candidates) {
      updStmt.run(c.student.id, c.nextCourse, c.nextBatch, nowIso, c.fee.id);
      journalItems.push({
        entityType: 'exam_fee',
        entityId: c.fee.id,
        entityLabel: `${c.fee.receipt_no || c.fee.id} (${c.fee.roll_no})`,
        actionLabel: `Linked ${c.fee.fee_head} ₹${c.fee.amount} to ${c.student.regNo}`,
        beforeData: {
          matched_student_id: c.fee.matched_student_id,
          matched: c.fee.matched,
          course: c.fee.course,
          batch: c.fee.batch,
        },
        afterData: {
          matched_student_id: c.student.id,
          matched: 1,
          course: c.nextCourse,
          batch: c.nextBatch,
        },
      });

      if (c.fee.fee_type === 'Revaluation') {
        revalFeeIds.push(c.fee.id);
        revalStuIds.push(c.student.id);
      } else {
        examFeeIds.push(c.fee.id);
        examStuIds.push(c.student.id);
      }
    }

    if (examFeeIds.length > 0) {
      reconcileOpenNotificationsForFeePush({
        feeIds: examFeeIds,
        matchedStudentIds: examStuIds,
        actorUsername: params.actorUsername,
      });
    }
    if (revalFeeIds.length > 0) {
      reconcileRevaluationPaymentsForPush({
        feeIds: revalFeeIds,
        matchedStudentIds: revalStuIds,
        actorUsername: params.actorUsername,
      });
    }

    const run = recordAutomationRun({
      jobKey: 'auto_link_fees',
      title: 'Auto-linked Waiting Fee Receipts',
      triggerSource: params.triggerSource,
      actorUsername: params.actorUsername,
      summary: `Linked ${candidates.length} previously unmatched fee receipt(s) to matching students and reconciled open notifications.`,
      items: journalItems,
      ipAddress: params.ipAddress,
    });
    runId = run?.id ?? null;

    const prefs = getAutomationSettings().prefs;
    aadhaarLinked = reconcileWaitingAadhaarFeeReviews({
      actorUsername: params.actorUsername,
      ipAddress: params.ipAddress,
      autoLinkNameThreshold: prefs.autoLinkNameThreshold ?? 0.85,
      walkinExactNameThreshold: prefs.walkinExactNameThreshold ?? 0.7,
      walkinConflictNameThreshold: prefs.walkinConflictNameThreshold ?? 0.5,
      walkinTypoNameThreshold: prefs.walkinTypoNameThreshold ?? 0.9,
    }).linkedCount;
  });

  return { linkedCount: candidates.length + aadhaarLinked, runId };
}

/**
 * Syncs stale stored `studentClass` / `percentage` fields with each student's
 * current CGPA, arrears count, and semesters entered. 100% Undoable.
 */
export function autoSyncStaleStudentClassifications(params: {
  triggerSource: string;
  actorUsername: string;
  ipAddress?: string | null;
}): { updatedCount: number; runId: string | null } {
  const stuRows = db
    .prepare('SELECT id, reg_no, course, batch, status, deleted, data_json FROM students WHERE deleted = 0')
    .all() as unknown as Array<{
    id: string;
    reg_no: string;
    course: string;
    batch: string;
    status: string;
    deleted: number;
    data_json: string;
  }>;

  const updates: Array<{
    id: string;
    regNo: string;
    course: string;
    batch: string;
    status: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
  }> = [];

  for (const row of stuRows) {
    const parsed = safeParseJson<Record<string, unknown> | null>(row.data_json, null);
    if (!parsed) continue;
    const semEntered = Number(parsed.semestersEntered) || 0;
    const cgpa = Number(parsed.cgpa) || 0;
    const arrearsCount = Number(parsed.arrearsCount) || 0;
    if (semEntered <= 0) continue;

    const cKey = courseKeyOf(String(parsed.course || row.course), String(parsed.regNo || row.reg_no));
    const expectedClass = classifyStudentClass(cKey, cgpa, arrearsCount, semEntered);
    const expectedPct = cgpa > 0 ? Number((cgpa * 10).toFixed(1)) : 0;

    const prevClass = String(parsed.studentClass || '');
    const prevPct = Number(parsed.percentage) || 0;

    if (prevClass !== expectedClass || Math.abs(prevPct - expectedPct) > 0.05) {
      const after = {
        ...parsed,
        studentClass: expectedClass,
        percentage: expectedPct,
      };
      updates.push({
        id: row.id,
        regNo: String(parsed.regNo || row.reg_no),
        course: String(parsed.course || row.course),
        batch: String(parsed.batch || row.batch),
        status: String(parsed.status || row.status),
        before: parsed,
        after,
      });
    }
  }

  if (updates.length === 0) {
    return { updatedCount: 0, runId: null };
  }

  const nowIso = new Date().toISOString();
  runInTransaction(() => {
    const updStmt = db.prepare('UPDATE students SET data_json = ?, updated_at = ? WHERE id = ?');
    for (const u of updates) {
      updStmt.run(JSON.stringify(u.after), nowIso, u.id);
    }
  });

  const run = recordAutomationRun({
    jobKey: 'auto_sync_classifications',
    title: 'Synchronized Stale CGPA Classifications',
    triggerSource: params.triggerSource,
    actorUsername: params.actorUsername,
    summary: `Updated CGPA classification & percentage on ${updates.length} student record(s).`,
    items: updates.map((u) => ({
      entityType: 'student',
      entityId: u.id,
      entityLabel: `${u.regNo} · ${String(u.after.fullName || '')}`,
      actionLabel: `${String(u.before.studentClass || 'None')} → ${String(u.after.studentClass)}`,
      beforeData: u.before,
      afterData: u.after,
    })),
    ipAddress: params.ipAddress,
  });

  return { updatedCount: updates.length, runId: run?.id ?? null };
}

/* ─────────────────── Daily Office Briefing ─────────────────── */

function findLatestLocalBackupAt(): string | null {
  try {
    const backupDir = path.resolve(path.dirname(DB_PATH_RESOLVED), '..', 'backups');
    if (!fs.existsSync(backupDir)) return null;
    const entries = fs.readdirSync(backupDir, { withFileTypes: true });
    let latestMs = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/\.(sqlite|db|gz|zip|bak)$/i.test(entry.name)) continue;
      const st = fs.statSync(path.join(backupDir, entry.name));
      if (st.mtimeMs > latestMs) latestMs = st.mtimeMs;
    }
    return latestMs > 0 ? new Date(latestMs).toISOString() : null;
  } catch {
    return null;
  }
}

export function buildAndSaveDailySummary(
  actorUsername = 'system',
  forceRefresh = false,
): DailySummaryReport {
  const todayIso = getTodayIsoIST();
  const yesterdayIso = addIsoDays(todayIso, -1);

  if (!forceRefresh) {
    const cached = db
      .prepare('SELECT payload_json, generated_at FROM daily_summaries WHERE summary_date = ?')
      .get(todayIso) as unknown as { payload_json: string; generated_at: string } | undefined;
    if (cached) {
      const ageMs = Date.now() - Date.parse(cached.generated_at);
      if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 10 * 60_000) {
        const parsed = safeParseJson<DailySummaryReport | null>(cached.payload_json, null);
        if (parsed) {
          parsed.recentRuns = listAutomationRuns(12);
          return parsed;
        }
      }
    }
  }

  // 1. Fee counter metrics
  const feeRows = db
    .prepare(
      `SELECT id, receipt_no, receipt_date, fee_head, fee_type, amount,
              roll_no, student_name, matched_student_id, matched, classification, synced_at
       FROM exam_fees
       WHERE deleted_at IS NULL`,
    )
    .all() as unknown as Array<{
    id: string;
    receipt_no: string;
    receipt_date: string;
    fee_head: string;
    fee_type: string;
    amount: number;
    roll_no: string;
    student_name: string;
    matched_student_id: string;
    matched: number;
    classification: string;
    synced_at: string;
  }>;

  let lastSyncedAt = '';
  let todayCount = 0;
  let todayTotal = 0;
  let yesterdayCount = 0;
  let yesterdayTotal = 0;
  let unallocatedOrOverpaidCount = 0;
  const byHeadTodayMap = new Map<string, { count: number; total: number }>();
  const unmatchedReceipts: DailySummaryReport['feeCounter']['unmatchedReceipts'] = [];

  for (const f of feeRows) {
    const synced = String(f.synced_at || '');
    if (synced > lastSyncedAt) lastSyncedAt = synced;
    const amt = Number(f.amount) || 0;

    if (f.receipt_date === todayIso) {
      todayCount++;
      todayTotal += amt;
      const cur = byHeadTodayMap.get(f.fee_head) || { count: 0, total: 0 };
      cur.count += 1;
      cur.total = Number((cur.total + amt).toFixed(2));
      byHeadTodayMap.set(f.fee_head, cur);
    } else if (f.receipt_date === yesterdayIso) {
      yesterdayCount++;
      yesterdayTotal += amt;
    }

    if (Number(f.matched) === 0) {
      unmatchedReceipts.push({
        id: f.id,
        receiptNo: f.receipt_no,
        rollNo: f.roll_no,
        studentName: f.student_name,
        feeHead: f.fee_head,
        amount: amt,
        receiptDate: f.receipt_date,
      });
    }

    if (f.classification === 'Unallocated' || f.classification === 'Overpaid') {
      unallocatedOrOverpaidCount++;
    }
  }

  const tombRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM exam_fee_tombstones WHERE active = 1')
    .get() as unknown as { cnt: number };

  // 2. Open notifications, 15-day Revaluation windows, overdue timetables
  const openNotifRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM exam_notifications WHERE deleted_at IS NULL AND status = 'open'")
    .get() as unknown as { cnt: number };

  const revalList = getRevaluationExamEligibilityList();
  const activeRevaluationWindows: DailySummaryReport['examsAndRevaluation']['activeRevaluationWindows'] = [];
  for (const item of revalList) {
    for (const win of item.semesterWindows || []) {
      if (win.windowStatus === 'Open' && win.revaluationEndDate) {
        activeRevaluationWindows.push({
          notificationId: item.notification.id,
          notificationTitle: item.notification.title,
          courseKey: win.courseKey,
          semester: win.semester,
          releaseDate: win.releaseDate || '',
          revaluationEndDate: win.revaluationEndDate,
          daysRemaining:
            typeof win.daysRemaining === 'number'
              ? Math.max(0, win.daysRemaining)
              : Math.max(0, daysBetweenIso(todayIso, win.revaluationEndDate)),
          applicationsCount: item.applicationsCount,
          paidCount: item.paidOrAckCount,
        });
      }
    }
  }
  activeRevaluationWindows.sort((a, b) => a.daysRemaining - b.daysRemaining);

  const scheduleRows = db
    .prepare('SELECT last_exam_date, result_declaration_date FROM exam_schedules')
    .all() as unknown as Array<{ last_exam_date: string; result_declaration_date: string }>;
  let overdueExamSchedulesCount = 0;
  for (const sc of scheduleRows) {
    if (sc.last_exam_date && !sc.result_declaration_date && daysBetweenIso(sc.last_exam_date, todayIso) > 45) {
      overdueExamSchedulesCount++;
    }
  }

  // 3. Students & Data Quality flags
  const stuRows = db
    .prepare('SELECT id, reg_no, course, status, data_json FROM students WHERE deleted = 0')
    .all() as unknown as Array<{
    id: string;
    reg_no: string;
    course: string;
    status: string;
    data_json: string;
  }>;

  let discontinuedCount = 0;
  let staleClassificationsCount = 0;
  let missingApaarsCount = 0;
  let missingAadhaarCount = 0;
  let missingMobileCount = 0;

  const aadhaarCounts = new Map<string, number>();
  const lawcetCounts = new Map<string, number>();
  const stuById = new Map<string, { fullName: string }>();

  for (const row of stuRows) {
    if (row.status === 'Discontinued') discontinuedCount++;
    const p = safeParseJson<Record<string, unknown> | null>(row.data_json, null);
    if (!p) continue;
    stuById.set(row.id, { fullName: String(p.fullName || '') });

    const semEntered = Number(p.semestersEntered) || 0;
    const cgpa = Number(p.cgpa) || 0;
    const arrearsCount = Number(p.arrearsCount) || 0;
    if (semEntered > 0) {
      const cKey = courseKeyOf(String(p.course || row.course), String(p.regNo || row.reg_no));
      const expectedClass = classifyStudentClass(cKey, cgpa, arrearsCount, semEntered);
      const expectedPct = cgpa > 0 ? Number((cgpa * 10).toFixed(1)) : 0;
      if (String(p.studentClass || '') !== expectedClass || Math.abs((Number(p.percentage) || 0) - expectedPct) > 0.05) {
        staleClassificationsCount++;
      }
    }

    const apaar = String(p.apaarId || '').trim();
    const aadhaar = String(p.aadhaarMasked || '').trim();
    const mobile = String(p.mobile || p.parentMobile || '').trim();
    const lawcet = String(p.lawcetHallTicket || '').trim().toUpperCase();

    if (!apaar) missingApaarsCount++;
    if (!aadhaar) missingAadhaarCount++;
    else {
      const normAad = aadhaar.replace(/\D/g, '');
      if (normAad.length >= 4) aadhaarCounts.set(normAad, (aadhaarCounts.get(normAad) || 0) + 1);
    }
    if (!mobile) missingMobileCount++;
    if (lawcet) lawcetCounts.set(lawcet, (lawcetCounts.get(lawcet) || 0) + 1);
  }

  let duplicateGroupsCount = 0;
  for (const cnt of aadhaarCounts.values()) if (cnt > 1) duplicateGroupsCount++;
  for (const cnt of lawcetCounts.values()) if (cnt > 1) duplicateGroupsCount++;

  let nameMismatchReceiptsCount = 0;
  for (const f of feeRows) {
    if (!f.matched_student_id) continue;
    const stu = stuById.get(f.matched_student_id);
    if (!stu) continue;
    const a = normalizeNameCmp(stu.fullName);
    const b = normalizeNameCmp(f.student_name);
    if (a && b && a !== b && !a.includes(b) && !b.includes(a)) {
      nameMismatchReceiptsCount++;
    }
  }

  const llmCfg = getLocalLlmConfig();
  const generatedAt = new Date().toISOString();

  const report: DailySummaryReport = {
    summaryDate: todayIso,
    generatedAt,
    generatedBy: actorUsername,
    feeCounter: {
      lastSyncedAt,
      todayCount,
      todayTotal: Number(todayTotal.toFixed(2)),
      yesterdayCount,
      yesterdayTotal: Number(yesterdayTotal.toFixed(2)),
      byHeadToday: Array.from(byHeadTodayMap.entries()).map(([feeHead, v]) => ({
        feeHead,
        count: v.count,
        total: v.total,
      })),
      unmatchedCount: unmatchedReceipts.length,
      unmatchedReceipts: unmatchedReceipts.slice(0, 20),
      unallocatedOrOverpaidCount,
      tombstonedCount: Number(tombRow?.cnt) || 0,
    },
    examsAndRevaluation: {
      openNotificationsCount: Number(openNotifRow?.cnt) || 0,
      activeRevaluationWindows,
      overdueExamSchedulesCount,
    },
    studentsAndQuality: {
      activeStudents: stuRows.length,
      discontinuedCount,
      staleClassificationsCount,
      nameMismatchReceiptsCount,
      duplicateGroupsCount,
      missingApaarsCount,
      missingAadhaarCount,
      missingMobileCount,
    },
    systemHealth: {
      sessionSecretConfigured: Boolean((process.env.SESSION_SECRET || '').trim()),
      examFeeApiKeyConfigured: Boolean(
        (process.env.EXAM_FEE_API_KEY || process.env.API_KEY || '').trim(),
      ),
      ollamaConfiguredModel: llmCfg.activeModel,
      ollamaBaseUrl: llmCfg.baseUrl,
      latestLocalBackupAt: findLatestLocalBackupAt(),
    },
    recentRuns: listAutomationRuns(12),
  };

  try {
    db.prepare(
      `INSERT INTO daily_summaries (summary_date, payload_json, generated_by, generated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(summary_date) DO UPDATE SET
         payload_json = excluded.payload_json,
         generated_by = excluded.generated_by,
         generated_at = excluded.generated_at`,
    ).run(todayIso, JSON.stringify(report), actorUsername, generatedAt);
  } catch {
    // non-fatal cache save
  }

  return report;
}

export function runWholeSoftwareAutoCheck(params: {
  triggerSource: string;
  actorUsername: string;
  ipAddress?: string | null;
}): {
  linkedFees: number;
  syncedClassifications: number;
  runsCreated: string[];
  summary: DailySummaryReport;
} {
  const settings = getAutomationSettings();
  const runsCreated: string[] = [];
  let linkedFees = 0;
  let syncedClassifications = 0;

  if (settings.prefs.autoLinkFeesOnStudentSave) {
    const res = autoLinkUnmatchedFeesToStudents({
      triggerSource: params.triggerSource,
      actorUsername: params.actorUsername,
      ipAddress: params.ipAddress,
    });
    linkedFees = res.linkedCount;
    if (res.runId) runsCreated.push(res.runId);
  }

  if (settings.prefs.autoSyncStaleClassifications) {
    const res = autoSyncStaleStudentClassifications({
      triggerSource: params.triggerSource,
      actorUsername: params.actorUsername,
      ipAddress: params.ipAddress,
    });
    syncedClassifications = res.updatedCount;
    if (res.runId) runsCreated.push(res.runId);
  }

  const summary = buildAndSaveDailySummary(params.actorUsername, true);
  return { linkedFees, syncedClassifications, runsCreated, summary };
}

let schedulerStarted = false;

export function startAutomationScheduler(): void {
  if (schedulerStarted) return;
  schedulerStarted = true;

  const runTick = () => {
    try {
      const settings = getAutomationSettings();
      if (settings.prefs.autoLinkFeesOnStudentSave) {
        autoLinkUnmatchedFeesToStudents({
          triggerSource: 'scheduler',
          actorUsername: 'system-scheduler',
        });
      }
      if (settings.prefs.dailySummaryEnabled) {
        const todayIso = getTodayIsoIST();
        const existing = db
          .prepare('SELECT 1 FROM daily_summaries WHERE summary_date = ?')
          .get(todayIso);
        if (!existing) {
          buildAndSaveDailySummary('system-scheduler', true);
        }
      }
    } catch {
      // keep background tick completely non-fatal
    }
  };

  // Run initial check shortly after boot (non-blocking), then hourly
  const bootTimer = setTimeout(runTick, 8_000);
  bootTimer.unref();

  const hourlyTimer = setInterval(runTick, 60 * 60_000);
  hourlyTimer.unref();
}
