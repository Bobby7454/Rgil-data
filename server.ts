import { ENV_LOAD_INFO } from './server/loadEnv.ts';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import {
  API_BASE,
  fetchStudentFromAknu,
  lookupAknuRaw,
  type AknuFetchStudentResult,
} from './server/aknuClient.ts';
import {
  bootstrapSuperAdminFromEnv,
  checkIpRateLimit,
  clearIpRateLimit,
  countSuperAdmins,
  createSessionForUser,
  extractClientIp,
  hashPassword,
  isEnvSuperAdminConfigured,
  recordFailedLoginAttempt,
  recordSuccessfulLogin,
  resolveSessionUser,
  revokeAllUserSessions,
  revokeSessionByHash,
  toPublicUser,
  validatePasswordStrength,
  validateUsername,
  verifyPasswordConstantTime,
  type DbUserRow,
  type PublicUser,
  type UserPermissions,
  type UserRole,
} from './server/auth.ts';
import { DB_PATH_RESOLVED, db, runInTransaction, writeAuditLog } from './server/db.ts';
import {
  extractTwelveDigits,
  isAadhaarKeyConfigured,
  isMaskedAadhaarFormat,
  maskAadhaar,
  redactAadhaarInString,
} from './server/aadhaarCrypto.ts';
import {
  applyRegNoMappings,
  deleteStudentAadhaar,
  getIdentityNeedsAttentionSummary,
  getStudentIdentifiersMasked,
  importFirstYearStudents,
  listFirstYearUploadBatches,
  listRegNoMappingBatches,
  previewFirstYearStudents,
  previewRegNoMappings,
  reconcileWaitingAadhaarFeeReviews,
  revealStudentAadhaar,
  syncStudentIdentifiers,
  undoFirstYearUploadBatch,
  undoRegNoMappingBatch,
  type FirstYearRawInputRow,
  type RegNoMappingRawInputRow as RegNoMappingRawRow,
} from './server/studentIdentity.ts';
import {
  isStudentVerifiedInOrderEntries,
  verifyReadmissionOrderDocument,
} from './server/orderVerifier.ts';
import { parseReadmissionDocument } from './server/readmissionParser.ts';
import {
  deleteReadmissionCorrection,
  listReadmissionCorrections,
  saveReadmissionCorrections,
} from './server/readmissionIntelligence.ts';
import type {
  PaperResultRecord,
  ReadmissionCorrectionInput,
  ResultStatus,
} from './src/types/academic.ts';
import { cleanRegNoDigits } from './src/utils/readmission.ts';
import {
  canonicalCohortKey,
  computeCohortProgressMap,
  courseKeyOf,
  evaluateStudentDiscontinuation,
  normalizeResultDateIso,
  normProgramme,
  totalSemestersForCourse,
} from './src/data/aknuCatalog.ts';
import {
  parseExamTimetableDocument,
  type ActiveCohortLookup,
} from './server/examTimetableParser.ts';
import { registerExamFeeRoutes } from './server/examFees.ts';
import { applyFeeCounterCors, subscribeExamLiveEvents } from './server/liveEvents.ts';
import {
  autoLinkUnmatchedFeesToStudents,
  buildAndSaveDailySummary,
  getAutomationRunById,
  getAutomationSettings,
  listAutomationRuns,
  recordAutomationRun,
  runWholeSoftwareAutoCheck,
  startAutomationScheduler,
  undoAutomationRun,
  updateAutomationSettings,
  type AutomationRunItemInput,
} from './server/automationHub.ts';
import {
  ensureAutoRevaluationFromResults,
  ensureRegistrationsAndAllocateForStudents,
  recomputeBatchSemesterProgress,
  registerExamNotificationRoutes,
} from './server/examNotifications.ts';
import {
  answerWithLearnedKnowledge,
  checkLocalLlmStatus,
  draftCollegeNotice,
  generateAcademicSummary,
  getLocalLlmConfig,
  narrateUniversalAnswer,
  sanitizeUniversalFilter,
  setActiveLocalLlmModel,
  translateUniversalQuery,
  warmUpOllamaModel,
  type AggregateSnapshot,
} from './server/localLlm.ts';
import {
  createConversation,
  deleteOwnedConversation,
  getConversationMessages,
  getOwnedConversation,
  listUserConversations,
  recordMessageFeedback,
} from './server/ai/conversations.ts';
import { extractUploadedDocument } from './server/ai/documentExtractor.ts';
import { runIntelligentAiChat } from './server/ai/orchestrator.ts';
import {
  deleteRagDocument,
  ensureSystemRagKnowledgeSeeded,
  indexRagDocument,
  listRagDocuments,
} from './server/ai/ragEngine.ts';
import {
  discoverDatabaseSchema,
  invalidateDiscoveredSchemaCache,
} from './server/ai/schemaDiscovery.ts';
import type { UploadedAttachmentInput } from './server/ai/types.ts';
import {
  deleteAiLearningMemory,
  executeUniversalStudentQuery,
  getCachedFullDatabaseProfile,
  invalidateAnalyticsCache,
  listAiLearningMemories,
  loadAndAnalyzeFullDatabase,
  parseUniversalQueryOffline,
  retrieveAndApplyMemories,
  saveAiLearningMemory,
  type UniversalStudentFilter,
} from './server/localAiAnalytics.ts';
import {
  countWebKnowledge,
  deleteWebKnowledgeRecord,
  gatherAndLearnFromWeb,
  isExternalKnowledgeQuestion,
  listWebKnowledge,
  runAutonomousLearningCycle,
  searchLocalWebKnowledge,
  type WebKnowledgeRecord,
} from './server/webKnowledgeEngine.ts';
import { isBatchValidForCourse } from './src/data/aknuCatalog.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const EXAM_FEE_API_KEY = (process.env.EXAM_FEE_API_KEY || process.env.API_KEY || '').trim();
const NUMERIC_REG = /^\d{8,14}$/;
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

interface AuthenticatedRequest extends Request {
  authUser?: PublicUser;
  authTokenHash?: string;
}

function sanitizeId(raw: unknown): string {
  const s = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64);
  return s || `rec_${Date.now()}`;
}

function truncateStr(val: unknown, max: number): string {
  return String(val ?? '').trim().slice(0, max);
}

function parseBool(val: unknown, fallback = false): boolean {
  if (typeof val === 'boolean') return val;
  if (val === 1 || val === '1' || val === 'true') return true;
  if (val === 0 || val === '0' || val === 'false') return false;
  return fallback;
}

const VALID_STUDENT_STATUSES = new Set(['Final', 'Provisional', 'Arrears', 'Discontinued']);
const VALID_RESULT_STATUSES = new Set(['Pass', 'Fail', 'AB']);

function extractRawAadhaarInput(raw: Record<string, unknown> | undefined | null): string {
  if (!raw || typeof raw !== 'object') return '';
  const candidates = [raw.aadhaarNumber, raw.aadhaar, raw.aadhaarNo, raw.aadhaarMasked];
  for (const c of candidates) {
    const s = String(c ?? '').trim();
    if (!s || isMaskedAadhaarFormat(s)) continue;
    const digits = extractTwelveDigits(s);
    if (digits) return digits;
    if (/^\d{8,14}$/.test(s.replace(/\s+/g, ''))) return s.replace(/\s+/g, '');
  }
  return '';
}

function sanitizeStudentRecord(raw: Record<string, unknown>, actorId: string): Record<string, unknown> {
  const regNo = truncateStr(raw.regNo, 32);
  const admissionNo = truncateStr(raw.admissionNo, 40);
  const fullName = truncateStr(raw.fullName, 120);
  if ((!regNo && !admissionNo) || !fullName) {
    throw new Error('Student record requires fullName and either regNo or admissionNo.');
  }
  const id = raw.id
    ? sanitizeId(raw.id)
    : regNo
      ? sanitizeId(regNo)
      : `stu_${crypto.randomUUID()}`;
  const statusRaw = truncateStr(raw.status, 24);
  const status = VALID_STUDENT_STATUSES.has(statusRaw) ? statusRaw : 'Provisional';
  const rawAadhaarField = truncateStr(raw.aadhaarNumber ?? raw.aadhaar ?? raw.aadhaarMasked, 32);
  const maskedAadhaarVal = rawAadhaarField
    ? isMaskedAadhaarFormat(rawAadhaarField)
      ? rawAadhaarField
      : maskAadhaar(rawAadhaarField)
    : '';

  return {
    id,
    ownerId: truncateStr(raw.ownerId || actorId, 64),
    regNo,
    regNoPending: !regNo,
    admissionNo,
    fullName,
    course: truncateStr(raw.course || 'LL.B. (3-Year)', 60),
    batch: truncateStr(raw.batch || '2024–27', 32),
    status,
    cgpa: Number(raw.cgpa) || 0,
    percentage: Number(raw.percentage) || 0,
    studentClass: truncateStr(raw.studentClass, 40),
    semestersEntered: Number(raw.semestersEntered) || 0,
    totalSemesters: Number(raw.totalSemesters) || 6,
    arrearsCount: Number(raw.arrearsCount) || 0,
    discontinuedReason: truncateStr(raw.discontinuedReason, 160),
    discontinuedSemester: Number(raw.discontinuedSemester) || 0,
    breakOfStudyAvailed: Boolean(raw.breakOfStudyAvailed),
    statusManuallyEdited: Boolean(raw.statusManuallyEdited),
    originalBatch: truncateStr(raw.originalBatch, 32),
    readmissionOrderId: truncateStr(raw.readmissionOrderId, 80),
    readmissionOrderNo: truncateStr(raw.readmissionOrderNo, 120),
    readmissionDate: truncateStr(raw.readmissionDate, 40),
    readmittedAcademicYear: truncateStr(raw.readmittedAcademicYear, 24),
    readmittedSemester: Math.max(0, Math.min(10, Number(raw.readmittedSemester) || 0)),
    breakOfStudyYears: truncateStr(raw.breakOfStudyYears, 80),
    readmissionRemarks: truncateStr(raw.readmissionRemarks, 240),
    transferStatus: ['Readmitted', 'Transferred In', 'Transferred Out'].includes(
      truncateStr(raw.transferStatus, 24),
    )
      ? truncateStr(raw.transferStatus, 24)
      : '',
    transferCollege: truncateStr(raw.transferCollege, 140),
    lawcetHallTicket: truncateStr(raw.lawcetHallTicket, 40),
    lawcetRank: Number(raw.lawcetRank) || 0,
    admissionCategory: truncateStr(raw.admissionCategory, 60),
    specialCategory: truncateStr(raw.specialCategory, 80),
    scholarship: truncateStr(raw.scholarship, 80),
    allotmentOrderUrl: truncateStr(raw.allotmentOrderUrl, 500),
    passportPhotoUrl: truncateStr(raw.passportPhotoUrl, 500),
    formEmail: truncateStr(raw.formEmail, 120),
    gender: truncateStr(raw.gender, 24),
    dob: truncateStr(raw.dob, 32),
    dobMonth: raw.dobMonth !== undefined ? Number(raw.dobMonth) || undefined : undefined,
    dobDay: raw.dobDay !== undefined ? Number(raw.dobDay) || undefined : undefined,
    age: Number(raw.age) || 0,
    bloodGroup: truncateStr(raw.bloodGroup, 16),
    caste: truncateStr(raw.caste, 32),
    subCaste: truncateStr(raw.subCaste, 60),
    aadhaarMasked: maskedAadhaarVal,
    aadhaarName: truncateStr(raw.aadhaarName, 120),
    aadhaarConsentNote: truncateStr(raw.aadhaarConsentNote, 240),
    identificationMarks: truncateStr(raw.identificationMarks, 240),
    apaarId: truncateStr(raw.apaarId, 32),
    fatherName: truncateStr(raw.fatherName, 120),
    motherName: truncateStr(raw.motherName, 120),
    parentMobile: truncateStr(raw.parentMobile, 24),
    alternateMobile: truncateStr(raw.alternateMobile, 24),
    occupation: truncateStr(raw.occupation, 80),
    doorNo: truncateStr(raw.doorNo, 60),
    street: truncateStr(raw.street, 120),
    areaLocation: truncateStr(raw.areaLocation, 100),
    villageTown: truncateStr(raw.villageTown, 100),
    mandal: truncateStr(raw.mandal, 80),
    doorStreet: truncateStr(raw.doorStreet, 160),
    areaMandal: truncateStr(raw.areaMandal, 180),
    district: truncateStr(raw.district, 80),
    state: truncateStr(raw.state, 60),
    pinCode: truncateStr(raw.pinCode, 12),
    mobile: truncateStr(raw.mobile, 24),
    email: truncateStr(raw.email, 120),
    degreeCourseName: truncateStr(raw.degreeCourseName, 100),
    degreeBranch: truncateStr(raw.degreeBranch, 120),
    degreeHallTicket: truncateStr(raw.degreeHallTicket, 40),
    degreeCgpaPercentage: truncateStr(raw.degreeCgpaPercentage, 32),
    degreePassedYearMonth: truncateStr(raw.degreePassedYearMonth, 40),
    degreeCollegeName: truncateStr(raw.degreeCollegeName, 160),
    degreeUniversity: truncateStr(raw.degreeUniversity, 160),
    interBoardName: truncateStr(raw.interBoardName, 100),
    interOtherBoardName: truncateStr(raw.interOtherBoardName, 100),
    interHallTicket: truncateStr(raw.interHallTicket, 40),
    interPassedYearMonth: truncateStr(raw.interPassedYearMonth, 40),
    interInstitution: truncateStr(raw.interInstitution, 160),
    interBoardYear: truncateStr(raw.interBoardYear, 80),
    interGroup: truncateStr(raw.interGroup, 60),
    interMarks: truncateStr(raw.interMarks, 32),
    interPercentage: truncateStr(raw.interPercentage, 16),
    sscBoardName: truncateStr(raw.sscBoardName, 100),
    sscOtherBoardName: truncateStr(raw.sscOtherBoardName, 100),
    sscPassedYearMonth: truncateStr(raw.sscPassedYearMonth, 40),
    sscSchool: truncateStr(raw.sscSchool, 160),
    sscBoardYear: truncateStr(raw.sscBoardYear, 80),
    sscMedium: truncateStr(raw.sscMedium, 32),
    sscHallTicket: truncateStr(raw.sscHallTicket, 40),
    sscGpa: truncateStr(raw.sscGpa, 32),
    flaggedIssue: truncateStr(raw.flaggedIssue, 60),
    lastSynced: truncateStr(raw.lastSynced, 80),
    deleted: Boolean(raw.deleted),
  };
}

function sanitizeResultRecord(raw: Record<string, unknown>, actorId: string): Record<string, unknown> {
  const regNo = truncateStr(raw.regNo, 32);
  const paperCode = truncateStr(raw.paperCode, 24);
  const subject = truncateStr(raw.subject, 140);
  if (!regNo || !paperCode || !subject) {
    throw new Error('Result record requires regNo, paperCode, and subject.');
  }
  const id = sanitizeId(raw.id || `${regNo}-${paperCode}`);
  const studentId = sanitizeId(raw.studentId || regNo);
  const statusRaw = truncateStr(raw.status, 12);
  const status = VALID_RESULT_STATUSES.has(statusRaw) ? statusRaw : 'Fail';

  return {
    id,
    ownerId: truncateStr(raw.ownerId || actorId, 64),
    studentId,
    regNo,
    studentName: truncateStr(raw.studentName || `Student ${regNo}`, 120),
    course: truncateStr(raw.course || 'LL.B. (3-Year)', 60),
    semester: Math.max(1, Math.min(10, Number(raw.semester) || 1)),
    session: truncateStr(raw.session, 32),
    paperCode,
    subject,
    internalMarks: Number(raw.internalMarks) || 0,
    externalMarks: Number(raw.externalMarks) || 0,
    totalMarks: Number(raw.totalMarks) || 0,
    credits: Number(raw.credits) || 5,
    grade: truncateStr(raw.grade, 8),
    status,
    clearedThrough: truncateStr(raw.clearedThrough || 'Not cleared', 40),
    clearedDate: truncateStr(raw.clearedDate || 'Not cleared', 32),
    ...(normalizeResultDateIso(raw.resultDate as string) || normalizeResultDateIso(raw.clearedDate as string)
      ? {
          resultDate:
            normalizeResultDateIso(raw.resultDate as string) ||
            normalizeResultDateIso(raw.clearedDate as string),
        }
      : {}),
    attempts: Math.max(1, Number(raw.attempts) || 1),
    history: truncateStr(raw.history, 240),
    gradePoint: Number(raw.gradePoint) || 0,
  };
}

function upsertStudentRow(
  record: Record<string, unknown>,
  actorId: string,
  opts?: { rawAadhaar?: string; source?: string },
): void {
  const now = new Date().toISOString();
  const cleanRegNo = String(record.regNo || '').trim();
  const cleanAdmissionNo = String(record.admissionNo || '').trim();
  record.regNo = cleanRegNo;
  record.regNoPending = !cleanRegNo;

  db.prepare(`
    INSERT INTO students (id, reg_no, admission_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      reg_no = excluded.reg_no,
      admission_no = excluded.admission_no,
      course = excluded.course,
      batch = excluded.batch,
      status = excluded.status,
      deleted = excluded.deleted,
      data_json = excluded.data_json,
      updated_at = excluded.updated_at
  `).run(
    String(record.id),
    cleanRegNo ? cleanRegNo : null,
    cleanAdmissionNo,
    String(record.course),
    String(record.batch),
    String(record.status),
    record.deleted ? 1 : 0,
    JSON.stringify(record),
    actorId,
    now,
    now,
  );

  if (!record.deleted) {
    const synced = syncStudentIdentifiers({
      studentId: String(record.id),
      regNo: cleanRegNo,
      admissionNo: cleanAdmissionNo,
      rawAadhaar: opts?.rawAadhaar,
      aadhaarConsentNote: String(record.aadhaarConsentNote || ''),
      source: opts?.source || 'student_upsert',
    });
    if (synced.aadhaarMasked && record.aadhaarMasked !== synced.aadhaarMasked) {
      record.aadhaarMasked = synced.aadhaarMasked;
      db.prepare('UPDATE students SET data_json = ? WHERE id = ?').run(
        JSON.stringify(record),
        String(record.id),
      );
    }
  } else {
    db.prepare('DELETE FROM identifiers WHERE student_id = ?').run(String(record.id));
  }
}

function upsertResultRow(record: Record<string, unknown>, actorId: string): void {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO results (id, student_id, reg_no, semester, paper_code, status, data_json, owner_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      student_id = excluded.student_id,
      reg_no = excluded.reg_no,
      semester = excluded.semester,
      paper_code = excluded.paper_code,
      status = excluded.status,
      data_json = excluded.data_json,
      updated_at = excluded.updated_at
  `).run(
    String(record.id),
    String(record.studentId),
    String(record.regNo),
    Number(record.semester),
    String(record.paperCode),
    String(record.status),
    JSON.stringify(record),
    actorId,
    now,
    now,
  );
}

/**
 * Non-destructive AKNU sync upsert:
 * Never deletes existing semesters, and never downgrades an already-archived 'Pass'
 * paper back to 'Fail' or 'AB' if the university portal removes older supplementary/RV rows.
 */
function upsertAknuResultNonDestructive(record: Record<string, unknown>, actorId: string): boolean {
  const id = String(record.id);
  const incomingStatus = String(record.status || '');
  const existing = db
    .prepare('SELECT status FROM results WHERE id = ?')
    .get(id) as unknown as { status: string } | undefined;
  if (existing && existing.status === 'Pass' && incomingStatus !== 'Pass') {
    return false;
  }
  upsertResultRow(record, actorId);
  return true;
}

/**
 * Reconciles automatic AKNU Rule 3 / Rule 9 discontinuation for students whose
 * own course+batch cohort has progressed past their highest recorded semester
 * (e.g., stopped at Sem 2 while their batch has completed Sem 3 / Sem 4).
 * Respects manual overrides, readmissions, Final students, and unsynced 0-paper rosters.
 */
function reconcileCohortDiscontinuations(
  actor?: { id: string; username: string; role: string } | null,
  ipAddress?: string | null,
): number {
  const stuRows = db
    .prepare('SELECT id, data_json FROM students WHERE deleted = 0')
    .all() as unknown as { id: string; data_json: string }[];
  if (stuRows.length < 2) return 0;

  const resRows = db
    .prepare('SELECT data_json FROM results')
    .all() as unknown as { data_json: string }[];
  if (resRows.length === 0) return 0;

  const parsedStudents: Record<string, unknown>[] = [];
  for (const r of stuRows) {
    try {
      parsedStudents.push(JSON.parse(r.data_json) as Record<string, unknown>);
    } catch {
      // ignore malformed row
    }
  }

  const parsedResults: Array<{
    studentId?: string;
    regNo?: string;
    semester: number;
    status: ResultStatus;
    grade: string;
  }> = [];
  const papersByStudentId = new Map<string, typeof parsedResults>();
  const papersByRegNo = new Map<string, typeof parsedResults>();

  for (const r of resRows) {
    try {
      const p = JSON.parse(r.data_json) as Partial<PaperResultRecord>;
      const sem = Number(p.semester) || 0;
      if (sem < 1) continue;
      const item = {
        studentId: p.studentId ? String(p.studentId) : '',
        regNo: p.regNo ? String(p.regNo) : '',
        semester: sem,
        status: (p.status || 'Fail') as ResultStatus,
        grade: String(p.grade || ''),
      };
      parsedResults.push(item);
      if (item.studentId) {
        const list = papersByStudentId.get(item.studentId) || [];
        list.push(item);
        papersByStudentId.set(item.studentId, list);
      }
      if (item.regNo) {
        const regKey = item.regNo.trim().toUpperCase();
        const list = papersByRegNo.get(regKey) || [];
        list.push(item);
        papersByRegNo.set(regKey, list);
      }
    } catch {
      // ignore malformed row
    }
  }

  const cohortMap = computeCohortProgressMap(
    parsedStudents.map((s) => ({
      id: String(s.id || ''),
      regNo: String(s.regNo || ''),
      course: String(s.course || ''),
      batch: String(s.batch || ''),
      deleted: Boolean(s.deleted),
      transferStatus: String(s.transferStatus || ''),
    })),
    parsedResults,
  );

  const updates: Record<string, unknown>[] = [];
  const restored: Record<string, unknown>[] = [];

  for (const s of parsedStudents) {
    const status = String(s.status || '');
    if (
      s.deleted ||
      status === 'Final' ||
      Boolean(s.statusManuallyEdited) ||
      String(s.transferStatus || '') === 'Transferred Out'
    ) {
      continue;
    }

    const stuId = String(s.id || '');
    const regNo = String(s.regNo || '');
    const course = String(s.course || '');
    const batch = String(s.batch || '');
    const cKey = canonicalCohortKey(course, batch, regNo);
    const cohort = cKey ? cohortMap.get(cKey) : undefined;

    const byId = stuId ? papersByStudentId.get(stuId) || [] : [];
    const byReg = regNo ? papersByRegNo.get(regNo.trim().toUpperCase()) || [] : [];
    const stuPapers =
      byId.length > 0 && byReg.length > 0
        ? Array.from(new Set([...byId, ...byReg]))
        : byId.length > 0
          ? byId
          : byReg;

    if (status === 'Discontinued') {
      const reason = String(s.discontinuedReason || '');
      const isAutoAllAbsentReason = reason.startsWith(
        'Discontinued — Marked AB in all papers for Sem ',
      );
      if (!isAutoAllAbsentReason || stuPapers.length === 0) continue;
      const evalCheck = evaluateStudentDiscontinuation(stuPapers, {
        cohortCompletedSemester: cohort?.completedSemester,
        cohortPublishedSemesters: cohort?.publishedSemesters,
        batchLabel: batch,
        totalSemesters: Number(s.totalSemesters) || totalSemestersForCourse(course),
        readmittedSemester: Number(s.readmittedSemester) || 0,
        allowZeroPaperCohortCheck: false,
      });
      if (!evalCheck.discontinued && evalCheck.rule9EligibleSemesters.length > 0) {
        const hasArrears =
          Number(s.arrearsCount || 0) > 0 || stuPapers.some((p) => p.status !== 'Pass');
        const totalSems = Number(s.totalSemesters) || totalSemestersForCourse(course);
        const semCount = new Set(stuPapers.map((p) => p.semester)).size;
        const restoredStatus = hasArrears
          ? 'Arrears'
          : semCount >= totalSems
            ? 'Final'
            : 'Provisional';
        restored.push({
          ...s,
          status: restoredStatus,
          discontinuedReason: '',
          discontinuedSemester: 0,
        });
      }
      continue;
    }

    if (!cohort || cohort.completedSemester <= 0) continue;
    if (!regNo && stuPapers.length === 0) continue;

    const hasBeenAknuSynced = /synced from aknu|discontinued check/i.test(
      String(s.lastSynced || ''),
    );
    if (stuPapers.length === 0 && !hasBeenAknuSynced) continue;

    const evalRes = evaluateStudentDiscontinuation(stuPapers, {
      cohortCompletedSemester: cohort.completedSemester,
      cohortPublishedSemesters: cohort.publishedSemesters,
      batchLabel: batch,
      totalSemesters: Number(s.totalSemesters) || totalSemestersForCourse(course),
      readmittedSemester: Number(s.readmittedSemester) || 0,
      allowZeroPaperCohortCheck: hasBeenAknuSynced,
    });

    if (evalRes.discontinued) {
      updates.push({
        ...s,
        status: 'Discontinued',
        discontinuedReason: truncateStr(evalRes.reason, 160),
        discontinuedSemester: evalRes.semester || 0,
      });
    }
  }

  if (updates.length === 0 && restored.length === 0) return 0;

  const actorId = actor?.id || 'system';
  runInTransaction(() => {
    for (const u of updates) {
      upsertStudentRow(u, actorId);
    }
    for (const r of restored) {
      upsertStudentRow(r, actorId);
    }
    if (updates.length > 0 && actor) {
      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'AUTO_DISCONTINUED_COHORT_SYNC',
        target: `${updates.length} student(s)`,
        details: `Auto-flagged ${updates.length} student(s) as Discontinued after cohort semester progression check: ${updates
          .slice(0, 5)
          .map((u) => `${String(u.fullName || u.regNo)} (${String(u.regNo)})`)
          .join(', ')}${updates.length > 5 ? '…' : ''}.`,
        ipAddress: ipAddress || null,
      });
    }
    if (restored.length > 0) {
      writeAuditLog({
        actorId: actor?.id || 'system',
        actorUsername: actor?.username || 'system',
        actorRole: actor?.role || 'system',
        action: 'AUTO_RESTORED_RULE9_FALSE_POSITIVE',
        target: `${restored.length} student(s)`,
        details: `Restored ${restored.length} student(s) falsely auto-flagged Discontinued for an earlier all-AB semester despite attending later semesters: ${restored
          .slice(0, 5)
          .map((r) => `${String(r.fullName || r.regNo)} (${String(r.regNo)})`)
          .join(', ')}${restored.length > 5 ? '…' : ''}.`,
        ipAddress: ipAddress || null,
      });
    }
  });

  return updates.length + restored.length;
}

function parseExactResultDateIso(raw: unknown): string | null {
  const iso = normalizeResultDateIso(raw == null ? '' : String(raw));
  return iso || null;
}

function autoLinkExamSchedulesFromResults(
  entries: Array<{ course: string; batch: string; semester: number; candidateDateIso?: string | null }>,
  actor: { id: string; username: string; role: string },
  ipAddress: string | null,
): number {
  if (entries.length === 0) return 0;
  const todayIso = new Date().toISOString().slice(0, 10);
  const dedup = new Map<string, { course: string; batch: string; semester: number; candidateDateIso: string | null }>();
  for (const e of entries) {
    if (!e.course || !e.batch || !Number.isInteger(e.semester) || e.semester < 1) continue;
    const key = `${e.course}|${e.batch}|${e.semester}`;
    const prev = dedup.get(key);
    const cand = e.candidateDateIso && /^\d{4}-\d{2}-\d{2}$/.test(e.candidateDateIso) ? e.candidateDateIso : null;
    if (!prev) {
      dedup.set(key, { course: e.course, batch: e.batch, semester: e.semester, candidateDateIso: cand });
    } else if (cand && (!prev.candidateDateIso || cand < prev.candidateDateIso)) {
      prev.candidateDateIso = cand;
    }
  }

  let linkedCount = 0;
  const nowIso = new Date().toISOString();
  const findPendingStmt = db.prepare(
    `SELECT id, title, last_exam_date
     FROM exam_schedules
     WHERE course = ? AND batch = ? AND semester = ?
       AND (result_declaration_date IS NULL OR result_declaration_date = '')`,
  );
  const updateStmt = db.prepare(
    `UPDATE exam_schedules
     SET result_declaration_date = ?,
         days_to_result = ?,
         status = 'Results Declared',
         result_date_source = 'auto-detected',
         updated_at = ?
     WHERE id = ?`,
  );

  for (const item of dedup.values()) {
    const pendingRows = findPendingStmt.all(item.course, item.batch, item.semester) as unknown as Array<{
      id: string;
      title: string;
      last_exam_date: string;
    }>;
    for (const row of pendingRows) {
      const lastExamDate = String(row.last_exam_date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(lastExamDate)) continue;
      const effectiveDate =
        item.candidateDateIso && item.candidateDateIso >= lastExamDate
          ? item.candidateDateIso
          : todayIso;
      if (effectiveDate < lastExamDate) continue;
      const tLast = Date.parse(`${lastExamDate}T00:00:00Z`);
      const tRes = Date.parse(`${effectiveDate}T00:00:00Z`);
      if (Number.isNaN(tLast) || Number.isNaN(tRes)) continue;
      const days = Math.round((tRes - tLast) / 86_400_000);
      if (days < 0) continue;

      updateStmt.run(effectiveDate, days, nowIso, row.id);
      linkedCount++;
      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'EXAM_RESULT_AUTO_DETECTED',
        target: `${item.batch} Sem ${item.semester}`,
        details: `Auto-detected results for "${row.title}" (${effectiveDate}, ${days} days after last exam ${lastExamDate}).`,
        ipAddress,
      });
    }
  }

  return linkedCount;
}

function syncPendingExamsFromStoredResults(
  actor: { id: string; username: string; role: string },
  ipAddress: string | null,
  onlyExamIds?: string[],
): number {
  const pendingRows = db
    .prepare(
      `SELECT id, course, batch, semester, last_exam_date
       FROM exam_schedules
       WHERE result_declaration_date IS NULL OR result_declaration_date = ''`,
    )
    .all() as unknown as Array<{
      id: string;
      course: string;
      batch: string;
      semester: number;
      last_exam_date: string;
    }>;

  const idSet = onlyExamIds && onlyExamIds.length > 0 ? new Set(onlyExamIds) : null;
  const entries: Array<{ course: string; batch: string; semester: number; candidateDateIso: string | null }> = [];

  const checkResultsStmt = db.prepare(
    `SELECT r.data_json, substr(r.created_at, 1, 10) AS saved_date
     FROM results r
     INNER JOIN students s ON (r.student_id = s.id OR r.reg_no = s.reg_no)
     WHERE s.deleted = 0
       AND s.course = ?
       AND s.batch = ?
       AND r.semester = ?`,
  );

  for (const exam of pendingRows) {
    if (idSet && !idSet.has(exam.id)) continue;
    const rows = checkResultsStmt.all(exam.course, exam.batch, Number(exam.semester)) as unknown as Array<{
      data_json: string;
      saved_date: string | null;
    }>;
    if (rows.length > 0) {
      const lastExam = String(exam.last_exam_date || '');
      let earliestOfficial: string | null = null;
      let earliestSaved: string | null = null;
      for (const rr of rows) {
        let parsed: { resultDate?: string; clearedDate?: string } = {};
        try {
          parsed = JSON.parse(rr.data_json || '{}') as { resultDate?: string; clearedDate?: string };
        } catch {
          parsed = {};
        }
        const official =
          parseExactResultDateIso(parsed.resultDate) || parseExactResultDateIso(parsed.clearedDate);
        if (official && (!lastExam || official >= lastExam)) {
          if (!earliestOfficial || official < earliestOfficial) earliestOfficial = official;
        }
        if (rr.saved_date && /^\d{4}-\d{2}-\d{2}$/.test(rr.saved_date) && (!lastExam || rr.saved_date >= lastExam)) {
          if (!earliestSaved || rr.saved_date < earliestSaved) earliestSaved = rr.saved_date;
        }
      }
      entries.push({
        course: exam.course,
        batch: exam.batch,
        semester: Number(exam.semester),
        candidateDateIso: earliestOfficial || earliestSaved,
      });
    }
  }

  return autoLinkExamSchedulesFromResults(entries, actor, ipAddress);
}

// --- Auth & RBAC Middleware ---

const SESSION_COOKIE_NAME = 'rgil_session';
const SESSION_COOKIE_MAX_AGE_SEC = 12 * 60 * 60; // 12 hours (matches SESSION_TTL_MS)
const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isSecureRequest(req: Request): boolean {
  const proto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return Boolean(req.secure || proto === 'https');
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function setSessionCookie(req: Request, res: Response, rawToken: string): void {
  const secure = isSecureRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    `Max-Age=${SESSION_COOKIE_MAX_AGE_SEC}`,
    'HttpOnly',
  ];
  if (secure) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: Request, res: Response): void {
  const secure = isSecureRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly',
  ];
  if (secure) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function verifyCookieCsrf(req: Request): boolean {
  const xrw = String(req.headers['x-requested-with'] || '').trim();
  if (xrw !== 'RGIL-Portal') {
    return false;
  }
  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
        .split(',')[0]
        .trim()
        .toLowerCase();
      if (!expectedHost || originHost !== expectedHost) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const header = req.headers.authorization || '';
  const bearerToken = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  let token = bearerToken;
  let usedCookie = false;

  if (!token) {
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[SESSION_COOKIE_NAME] || '';
    if (cookieToken) {
      token = cookieToken;
      usedCookie = true;
    }
  }

  if (!token) {
    res.status(401).json({ ok: false, error: 'Authentication required. Please sign in.' });
    return;
  }

  if (usedCookie && STATE_CHANGING_METHODS.has(req.method.toUpperCase())) {
    if (!verifyCookieCsrf(req)) {
      res.status(403).json({
        ok: false,
        error: 'Request blocked by cross-site protection. Please reload the page.',
      });
      return;
    }
  }

  const resolved = resolveSessionUser(token);
  if (!resolved) {
    if (usedCookie) clearSessionCookie(req, res);
    res.status(401).json({ ok: false, error: 'Session expired or revoked. Please sign in again.' });
    return;
  }
  req.authUser = resolved.user;
  req.authTokenHash = resolved.tokenHash;
  next();
}

function requireSuperAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.authUser || req.authUser.role !== 'super_admin') {
    res.status(403).json({
      ok: false,
      error: 'Super Admin privileges are required for this action.',
    });
    return;
  }
  next();
}

function requirePermission(permission: keyof UserPermissions) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const user = req.authUser;
    if (!user) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    if (user.role === 'super_admin' || user.permissions[permission]) {
      next();
      return;
    }
    res.status(403).json({
      ok: false,
      error: `Access denied: your account does not have "${permission}" permission. Contact the Super Admin.`,
    });
  };
}

// --- AKNU Batch Sync Worker ---

interface SyncJob {
  id: string;
  ownerUid: string;
  running: boolean;
  cancel: boolean;
  total: number;
  done: number;
  ok: number;
  failed: number;
  empty: number;
  partial: number;
  current: string;
  startedAt: string;
  finishedAt: string | null;
  errors: { regNo: string; error: string }[];
  resultsByReg: Record<string, AknuFetchStudentResult>;
}

let activeJob: SyncJob | null = null;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function runSyncJob(job: SyncJob, regs: string[]): Promise<void> {
  let cursor = 0;
  const worker = async () => {
    while (!job.cancel) {
      const idx = cursor++;
      if (idx >= regs.length) return;
      const regNo = regs[idx];
      job.current = regNo;
      try {
        const fetched = await fetchStudentFromAknu(regNo);
        job.ok++;
        if (fetched.rows.length === 0) job.empty++;
        if (fetched.partial) job.partial++;
        job.resultsByReg[regNo] = fetched;
      } catch (err) {
        job.failed++;
        if (job.errors.length < 200) {
          job.errors.push({
            regNo,
            error: err instanceof Error ? err.message : 'Fetch error',
          });
        }
      }
      job.done++;
      await sleep(250);
    }
  };

  try {
    await Promise.all([worker(), worker(), worker()]);
  } finally {
    job.running = false;
    job.finishedAt = new Date().toISOString();
  }
}

function serializeJob(job: SyncJob | null) {
  if (!job) return null;
  return {
    id: job.id,
    running: job.running,
    cancel: job.cancel,
    total: job.total,
    done: job.done,
    ok: job.ok,
    failed: job.failed,
    empty: job.empty,
    partial: job.partial,
    current: job.current,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    errors: job.errors.slice(0, 50),
    resultsByReg: job.resultsByReg,
  };
}

async function startServer(): Promise<void> {
  // Optional env-driven Super Admin bootstrap for Linux server automation
  bootstrapSuperAdminFromEnv();

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  const defaultJsonParser = express.json({ limit: '5mb' });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (
      req.path === '/api/readmissions/parse' ||
      req.path === '/api/readmissions/apply' ||
      req.path === '/api/students/photos/bulk' ||
      (req.path === '/api/exam-notifications/parse-pdf' && req.method === 'POST') ||
      (req.path === '/api/exam-notifications' && req.method === 'POST') ||
      (/^\/api\/exam-notifications\/[^/]+$/.test(req.path) && req.method === 'PUT') ||
      /^\/api\/students\/[^/]+\/photo$/.test(req.path)
    ) {
      next();
      return;
    }
    defaultJsonParser(req, res, next);
  });

  // Hardened HTTP response headers
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.path.startsWith('/api/') && !/^\/api\/students\/[^/]+\/photo$/.test(req.path)) {
      res.setHeader('Cache-Control', 'no-store');
    }
    // Automatically invalidate AI schema & analytics caches whenever institutional records change
    if (
      (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') &&
      /^\/api\/(?:students|results|readmission|exam-schedules|exam-notifications|batch-semesters|paper-catalog|exam-fees|sync-logs|aknu)\b/.test(req.path)
    ) {
      res.on('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 400) {
          invalidateDiscoveredSchemaCache();
          invalidateAnalyticsCache();
        }
      });
    }
    next();
  });

  app.options('/api/health', (req: Request, res: Response) => {
    applyFeeCounterCors(req, res);
    res.status(204).end();
  });

  app.get('/api/health', (req: Request, res: Response) => {
    applyFeeCounterCors(req, res);
    res.json({ ok: true, apiBase: API_BASE });
  });

  // --- Authentication & Initial Super Admin Setup ---

  app.get('/api/auth/status', (_req: Request, res: Response) => {
    const initialized = countSuperAdmins() > 0;
    res.json({
      ok: true,
      initialized,
      envConfigured: isEnvSuperAdminConfigured(),
    });
  });

  app.post('/api/auth/setup', (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    const rate = checkIpRateLimit(ip);
    if (!rate.allowed) {
      res.status(429).json({
        ok: false,
        error: `Too many requests. Try again in ${rate.retryAfterSec}s.`,
      });
      return;
    }

    if (countSuperAdmins() > 0) {
      res.status(403).json({
        ok: false,
        error: 'Super Admin is already initialized. Please sign in with your credentials.',
      });
      return;
    }

    const body = (req.body || {}) as {
      username?: string;
      fullName?: string;
      password?: string;
    };
    const username = String(body.username || '').trim().toLowerCase();
    const fullName = truncateStr(body.fullName || 'Super Administrator', 80) || 'Super Administrator';
    const password = String(body.password || '');

    const userErr = validateUsername(username);
    if (userErr) {
      res.status(400).json({ ok: false, error: userErr });
      return;
    }
    const passErr = validatePasswordStrength(password);
    if (passErr) {
      res.status(400).json({ ok: false, error: passErr });
      return;
    }

    try {
      const created = runInTransaction(() => {
        if (countSuperAdmins() > 0) {
          throw new Error('ALREADY_INITIALIZED');
        }
        const now = new Date().toISOString();
        const id = `sa_${crypto.randomBytes(8).toString('hex')}`;
        const passwordHash = hashPassword(password);

        db.prepare(`
          INSERT INTO users (
            id, username, full_name, role, password_hash,
            is_active, must_change_password,
            can_view, can_add, can_edit, can_delete, can_bulk_upload, can_aknu_sync, can_export,
            last_login_at, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, 'super_admin', ?, 1, 0, 1, 1, 1, 1, 1, 1, 1, ?, 'initial_setup', ?, ?)
        `).run(id, username, fullName, passwordHash, now, now, now);

        writeAuditLog({
          actorId: id,
          actorUsername: username,
          actorRole: 'super_admin',
          action: 'SUPER_ADMIN_INITIALIZED',
          target: username,
          details: 'Initial Super Admin account claimed via first-run setup.',
          ipAddress: ip,
        });

        const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as unknown as DbUserRow;
        return row;
      });

      const token = createSessionForUser(
        created.id,
        ip,
        String(req.headers['user-agent'] || ''),
      );
      clearIpRateLimit(ip);
      setSessionCookie(req, res, token);
      res.status(201).json({
        ok: true,
        token,
        user: toPublicUser(created),
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'ALREADY_INITIALIZED') {
        res.status(403).json({
          ok: false,
          error: 'Super Admin is already initialized. Please sign in.',
        });
        return;
      }
      res.status(500).json({ ok: false, error: 'Failed to initialize Super Admin account.' });
    }
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    const rate = checkIpRateLimit(ip);
    if (!rate.allowed) {
      res.status(429).json({
        ok: false,
        error: `Too many sign-in attempts. Please wait ${rate.retryAfterSec} seconds.`,
      });
      return;
    }

    const body = (req.body || {}) as { username?: string; password?: string };
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');

    if (!username || !password) {
      res.status(400).json({ ok: false, error: 'Enter both username and password.' });
      return;
    }

    const userRow = db
      .prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE')
      .get(username) as DbUserRow | undefined;

    if (!userRow) {
      // Equalize timing with dummy scrypt verification
      verifyPasswordConstantTime(password, null);
      writeAuditLog({
        actorUsername: username,
        actorRole: 'anonymous',
        action: 'LOGIN_FAILED_UNKNOWN_USER',
        target: username,
        details: 'Attempted sign-in with non-existent username.',
        ipAddress: ip,
      });
      res.status(401).json({ ok: false, error: 'Invalid username or password.' });
      return;
    }

    if (userRow.locked_until && userRow.locked_until > Date.now()) {
      const minsLeft = Math.max(1, Math.ceil((userRow.locked_until - Date.now()) / 60_000));
      res.status(423).json({
        ok: false,
        error: `Account temporarily locked after repeated failed attempts. Try again in ${minsLeft} minute(s) or contact the Super Admin.`,
      });
      return;
    }

    const valid = verifyPasswordConstantTime(password, userRow.password_hash);
    if (!valid) {
      if (userRow.is_active === 1) {
        const { locked } = recordFailedLoginAttempt(userRow, ip);
        res.status(locked ? 423 : 401).json({
          ok: false,
          error: locked
            ? 'Too many failed attempts. Account locked for 15 minutes.'
            : 'Invalid username or password.',
        });
        return;
      }
      res.status(401).json({ ok: false, error: 'Invalid username or password.' });
      return;
    }

    if (userRow.is_active !== 1) {
      writeAuditLog({
        actorId: userRow.id,
        actorUsername: userRow.username,
        actorRole: userRow.role,
        action: 'LOGIN_BLOCKED_SUSPENDED',
        target: userRow.username,
        details: 'Attempted sign-in on deactivated account.',
        ipAddress: ip,
      });
      res.status(403).json({
        ok: false,
        error: 'This account has been deactivated by the Super Admin.',
      });
      return;
    }

    recordSuccessfulLogin(userRow, ip);
    clearIpRateLimit(ip);
    const token = createSessionForUser(
      userRow.id,
      ip,
      String(req.headers['user-agent'] || ''),
    );
    const freshRow = db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(userRow.id) as unknown as DbUserRow;
    setSessionCookie(req, res, token);
    res.json({
      ok: true,
      token,
      user: toPublicUser(freshRow),
    });
  });

  app.post('/api/auth/logout', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    if (req.authTokenHash) {
      revokeSessionByHash(req.authTokenHash);
    }
    clearSessionCookie(req, res);
    if (req.authUser) {
      writeAuditLog({
        actorId: req.authUser.id,
        actorUsername: req.authUser.username,
        actorRole: req.authUser.role,
        action: 'LOGOUT',
        target: req.authUser.username,
        ipAddress: extractClientIp(req),
      });
    }
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    res.json({ ok: true, user: req.authUser });
  });

  app.post('/api/auth/change-credentials', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const ip = extractClientIp(req);
    const rate = checkIpRateLimit(ip);
    if (!rate.allowed) {
      res.status(429).json({
        ok: false,
        error: `Too many requests. Try again in ${rate.retryAfterSec} seconds.`,
      });
      return;
    }
    const body = (req.body || {}) as {
      currentPassword?: string;
      newPassword?: string;
      newUsername?: string;
      newFullName?: string;
    };

    const currentPassword = String(body.currentPassword || '');
    if (!currentPassword) {
      res.status(400).json({ ok: false, error: 'Current password is required to update credentials.' });
      return;
    }

    const existingRow = db.prepare('SELECT * FROM users WHERE id = ?').get(actor.id) as
      | DbUserRow
      | undefined;
    if (!existingRow) {
      res.status(404).json({ ok: false, error: 'Account not found.' });
      return;
    }

    if (!verifyPasswordConstantTime(currentPassword, existingRow.password_hash)) {
      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'CREDENTIAL_CHANGE_FAILED',
        target: actor.username,
        details: 'Current password verification failed.',
        ipAddress: ip,
      });
      res.status(401).json({ ok: false, error: 'Current password is incorrect.' });
      return;
    }

    let nextUsername = existingRow.username;
    let nextFullName = existingRow.full_name;
    let nextPasswordHash = existingRow.password_hash;
    let passwordChanged = false;
    const changes: string[] = [];

    // Super Admin can also update own username; all users can update display name & password
    if (typeof body.newUsername === 'string' && body.newUsername.trim()) {
      const candidate = body.newUsername.trim().toLowerCase();
      if (candidate !== existingRow.username.toLowerCase()) {
        if (actor.role !== 'super_admin') {
          res.status(403).json({
            ok: false,
            error: 'Only the Super Admin can change usernames.',
          });
          return;
        }
        const err = validateUsername(candidate);
        if (err) {
          res.status(400).json({ ok: false, error: err });
          return;
        }
        const clash = db
          .prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id != ?')
          .get(candidate, actor.id);
        if (clash) {
          res.status(409).json({ ok: false, error: 'That username is already in use.' });
          return;
        }
        nextUsername = candidate;
        changes.push(`username -> ${candidate}`);
      }
    }

    if (typeof body.newFullName === 'string' && body.newFullName.trim()) {
      const cleanedName = truncateStr(body.newFullName, 80);
      if (cleanedName && cleanedName !== existingRow.full_name) {
        nextFullName = cleanedName;
        changes.push('display name');
      }
    }

    if (typeof body.newPassword === 'string' && body.newPassword.length > 0) {
      const passErr = validatePasswordStrength(body.newPassword);
      if (passErr) {
        res.status(400).json({ ok: false, error: passErr });
        return;
      }
      nextPasswordHash = hashPassword(body.newPassword);
      passwordChanged = true;
      changes.push('password');
    }

    if (changes.length === 0) {
      res.status(400).json({ ok: false, error: 'Provide a new password, username, or name to update.' });
      return;
    }

    const now = new Date().toISOString();
    runInTransaction(() => {
      db.prepare(`
        UPDATE users
        SET username = ?, full_name = ?, password_hash = ?, must_change_password = ?, updated_at = ?
        WHERE id = ?
      `).run(
        nextUsername,
        nextFullName,
        nextPasswordHash,
        passwordChanged ? 0 : existingRow.must_change_password,
        now,
        actor.id,
      );

      // Revoke all other sessions when credentials change
      if (passwordChanged || nextUsername !== existingRow.username) {
        revokeAllUserSessions(actor.id, req.authTokenHash);
      }

      writeAuditLog({
        actorId: actor.id,
        actorUsername: nextUsername,
        actorRole: actor.role,
        action: 'CREDENTIALS_UPDATED',
        target: nextUsername,
        details: `Updated: ${changes.join(', ')}. Other sessions revoked.`,
        ipAddress: ip,
      });
    });

    const updatedRow = db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(actor.id) as unknown as DbUserRow;
    res.json({ ok: true, user: toPublicUser(updatedRow) });
  });

  // --- Super Admin User & Permission Management Routes ---

  app.get('/api/admin/users', requireAuth, requireSuperAdmin, (_req: AuthenticatedRequest, res: Response) => {
    const now = Date.now();
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);

    const rows = db
      .prepare('SELECT * FROM users ORDER BY CASE WHEN role = \'super_admin\' THEN 0 ELSE 1 END, username ASC')
      .all() as unknown as DbUserRow[];

    const sessionCounts = db
      .prepare('SELECT user_id, COUNT(*) as cnt FROM sessions WHERE expires_at > ? GROUP BY user_id')
      .all(now) as unknown as { user_id: string; cnt: number }[];
    const countMap = new Map(sessionCounts.map((s) => [s.user_id, Number(s.cnt)]));

    res.json({
      ok: true,
      users: rows.map((r) => toPublicUser(r, countMap.get(r.id) || 0)),
    });
  });

  app.post('/api/admin/users', requireAuth, requireSuperAdmin, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const ip = extractClientIp(req);
    const body = (req.body || {}) as {
      username?: string;
      fullName?: string;
      password?: string;
      role?: UserRole;
      mustChangePassword?: boolean;
      permissions?: Partial<UserPermissions>;
    };

    const username = String(body.username || '').trim().toLowerCase();
    const fullName = truncateStr(body.fullName || '', 80);
    const password = String(body.password || '');
    const role: UserRole = body.role === 'super_admin' ? 'super_admin' : 'admin';

    const userErr = validateUsername(username);
    if (userErr) {
      res.status(400).json({ ok: false, error: userErr });
      return;
    }
    if (!fullName) {
      res.status(400).json({ ok: false, error: 'Full name is required.' });
      return;
    }
    const passErr = validatePasswordStrength(password);
    if (passErr) {
      res.status(400).json({ ok: false, error: passErr });
      return;
    }

    const exists = db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(username);
    if (exists) {
      res.status(409).json({ ok: false, error: `Username "${username}" already exists.` });
      return;
    }

    const perms = body.permissions || {};
    const isSuper = role === 'super_admin';
    const canView = isSuper ? 1 : parseBool(perms.canView, true) ? 1 : 0;
    const canAdd = isSuper ? 1 : parseBool(perms.canAdd, false) ? 1 : 0;
    const canEdit = isSuper ? 1 : parseBool(perms.canEdit, false) ? 1 : 0;
    const canDelete = isSuper ? 1 : parseBool(perms.canDelete, false) ? 1 : 0;
    const canBulkUpload = isSuper ? 1 : parseBool(perms.canBulkUpload, false) ? 1 : 0;
    const canAknuSync = isSuper ? 1 : parseBool(perms.canAknuSync, false) ? 1 : 0;
    const canExport = isSuper ? 1 : parseBool(perms.canExport, true) ? 1 : 0;
    const mustChange = parseBool(body.mustChangePassword, true) ? 1 : 0;

    const id = `${isSuper ? 'sa' : 'adm'}_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    const passwordHash = hashPassword(password);

    runInTransaction(() => {
      db.prepare(`
        INSERT INTO users (
          id, username, full_name, role, password_hash,
          is_active, must_change_password,
          can_view, can_add, can_edit, can_delete, can_bulk_upload, can_aknu_sync, can_export,
          created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        username,
        fullName,
        role,
        passwordHash,
        mustChange,
        canView,
        canAdd,
        canEdit,
        canDelete,
        canBulkUpload,
        canAknuSync,
        canExport,
        actor.username,
        now,
        now,
      );

      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'USER_CREATED',
        target: username,
        details: `Created ${role} account (add=${canAdd}, edit=${canEdit}, delete=${canDelete}, upload=${canBulkUpload}, aknu=${canAknuSync}, export=${canExport}).`,
        ipAddress: ip,
      });
    });

    const created = db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(id) as unknown as DbUserRow;
    res.status(201).json({ ok: true, user: toPublicUser(created, 0) });
  });

  app.patch('/api/admin/users/:id', requireAuth, requireSuperAdmin, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const ip = extractClientIp(req);
    const targetId = String(req.params.id || '').trim();
    if (!SAFE_ID_REGEX.test(targetId)) {
      res.status(400).json({ ok: false, error: 'Invalid user ID.' });
      return;
    }

    const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId) as
      | DbUserRow
      | undefined;
    if (!existing) {
      res.status(404).json({ ok: false, error: 'User not found.' });
      return;
    }

    const body = (req.body || {}) as {
      fullName?: string;
      role?: UserRole;
      isActive?: boolean;
      unlockAccount?: boolean;
      resetPassword?: string;
      mustChangePassword?: boolean;
      permissions?: Partial<UserPermissions>;
    };

    const nextRole: UserRole =
      body.role === 'super_admin' || body.role === 'admin' ? body.role : existing.role;
    const nextIsActive =
      body.isActive !== undefined ? (parseBool(body.isActive, true) ? 1 : 0) : existing.is_active;

    // Safeguard: never leave the system without an active Super Admin, and block self-deactivation/demotion
    if (existing.id === actor.id && (nextIsActive !== 1 || nextRole !== 'super_admin')) {
      res.status(400).json({
        ok: false,
        error: 'You cannot deactivate or demote your own active Super Admin account.',
      });
      return;
    }
    if (
      existing.role === 'super_admin' &&
      existing.is_active === 1 &&
      (nextRole !== 'super_admin' || nextIsActive !== 1) &&
      countSuperAdmins() <= 1
    ) {
      res.status(400).json({
        ok: false,
        error: 'Cannot deactivate or demote the last remaining Super Admin.',
      });
      return;
    }

    let nextPasswordHash = existing.password_hash;
    let nextMustChange =
      body.mustChangePassword !== undefined
        ? parseBool(body.mustChangePassword, false)
          ? 1
          : 0
        : existing.must_change_password;
    let revokeSessions = nextIsActive !== 1;
    const notes: string[] = [];

    if (typeof body.resetPassword === 'string' && body.resetPassword.length > 0) {
      const passErr = validatePasswordStrength(body.resetPassword);
      if (passErr) {
        res.status(400).json({ ok: false, error: passErr });
        return;
      }
      nextPasswordHash = hashPassword(body.resetPassword);
      nextMustChange = 1;
      revokeSessions = true;
      notes.push('password reset');
    }

    const nextFullName =
      typeof body.fullName === 'string' && body.fullName.trim()
        ? truncateStr(body.fullName, 80)
        : existing.full_name;

    const perms = body.permissions || {};
    const isSuper = nextRole === 'super_admin';
    const canView = isSuper
      ? 1
      : perms.canView !== undefined
        ? parseBool(perms.canView, true)
          ? 1
          : 0
        : existing.can_view;
    const canAdd = isSuper
      ? 1
      : perms.canAdd !== undefined
        ? parseBool(perms.canAdd, false)
          ? 1
          : 0
        : existing.can_add;
    const canEdit = isSuper
      ? 1
      : perms.canEdit !== undefined
        ? parseBool(perms.canEdit, false)
          ? 1
          : 0
        : existing.can_edit;
    const canDelete = isSuper
      ? 1
      : perms.canDelete !== undefined
        ? parseBool(perms.canDelete, false)
          ? 1
          : 0
        : existing.can_delete;
    const canBulkUpload = isSuper
      ? 1
      : perms.canBulkUpload !== undefined
        ? parseBool(perms.canBulkUpload, false)
          ? 1
          : 0
        : existing.can_bulk_upload;
    const canAknuSync = isSuper
      ? 1
      : perms.canAknuSync !== undefined
        ? parseBool(perms.canAknuSync, false)
          ? 1
          : 0
        : existing.can_aknu_sync;
    const canExport = isSuper
      ? 1
      : perms.canExport !== undefined
        ? parseBool(perms.canExport, true)
          ? 1
          : 0
        : existing.can_export;

    const unlock = parseBool(body.unlockAccount, false);
    const nextFailedAttempts = unlock ? 0 : existing.failed_attempts;
    const nextLockedUntil = unlock ? null : existing.locked_until;

    if (nextIsActive !== existing.is_active) {
      notes.push(nextIsActive === 1 ? 'activated' : 'suspended');
    }
    if (nextRole !== existing.role) {
      notes.push(`role -> ${nextRole}`);
    }
    if (unlock) {
      notes.push('unlocked');
    }
    if (body.permissions) {
      notes.push(
        `perms(add=${canAdd},edit=${canEdit},del=${canDelete},upload=${canBulkUpload},aknu=${canAknuSync},exp=${canExport})`,
      );
    }

    const now = new Date().toISOString();
    runInTransaction(() => {
      db.prepare(`
        UPDATE users
        SET full_name = ?, role = ?, password_hash = ?, is_active = ?, must_change_password = ?,
            can_view = ?, can_add = ?, can_edit = ?, can_delete = ?,
            can_bulk_upload = ?, can_aknu_sync = ?, can_export = ?,
            failed_attempts = ?, locked_until = ?, updated_at = ?
        WHERE id = ?
      `).run(
        nextFullName,
        nextRole,
        nextPasswordHash,
        nextIsActive,
        nextMustChange,
        canView,
        canAdd,
        canEdit,
        canDelete,
        canBulkUpload,
        canAknuSync,
        canExport,
        nextFailedAttempts,
        nextLockedUntil,
        now,
        targetId,
      );

      if (revokeSessions) {
        revokeAllUserSessions(targetId);
      }

      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'USER_UPDATED',
        target: existing.username,
        details: notes.length > 0 ? notes.join('; ') : 'Updated user profile.',
        ipAddress: ip,
      });
    });

    const updated = db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(targetId) as unknown as DbUserRow;
    const activeCountRow = db
      .prepare('SELECT COUNT(*) as cnt FROM sessions WHERE user_id = ? AND expires_at > ?')
      .get(targetId, Date.now()) as unknown as { cnt: number };

    res.json({
      ok: true,
      user: toPublicUser(updated, Number(activeCountRow?.cnt || 0)),
    });
  });

  app.post(
    '/api/admin/users/:id/revoke-sessions',
    requireAuth,
    requireSuperAdmin,
    (req: AuthenticatedRequest, res: Response) => {
      const actor = req.authUser!;
      const targetId = String(req.params.id || '').trim();
      if (!SAFE_ID_REGEX.test(targetId)) {
        res.status(400).json({ ok: false, error: 'Invalid user ID.' });
        return;
      }
      const existing = db.prepare('SELECT username FROM users WHERE id = ?').get(targetId) as
        | { username: string }
        | undefined;
      if (!existing) {
        res.status(404).json({ ok: false, error: 'User not found.' });
        return;
      }
      revokeAllUserSessions(targetId, targetId === actor.id ? req.authTokenHash : undefined);
      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'SESSIONS_REVOKED',
        target: existing.username,
        details: 'Forced sign-out of active sessions.',
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true });
    },
  );

  app.delete('/api/admin/users/:id', requireAuth, requireSuperAdmin, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const ip = extractClientIp(req);
    const targetId = String(req.params.id || '').trim();
    if (!SAFE_ID_REGEX.test(targetId)) {
      res.status(400).json({ ok: false, error: 'Invalid user ID.' });
      return;
    }

    const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId) as
      | DbUserRow
      | undefined;
    if (!existing) {
      res.status(404).json({ ok: false, error: 'User not found.' });
      return;
    }
    if (existing.id === actor.id) {
      res.status(400).json({ ok: false, error: 'You cannot delete your own Super Admin account.' });
      return;
    }
    if (existing.role === 'super_admin' && countSuperAdmins() <= 1) {
      res.status(400).json({ ok: false, error: 'Cannot delete the last remaining Super Admin.' });
      return;
    }

    runInTransaction(() => {
      revokeAllUserSessions(targetId);
      db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'USER_DELETED',
        target: existing.username,
        details: `Deleted ${existing.role} account "${existing.username}".`,
        ipAddress: ip,
      });
    });

    res.json({ ok: true });
  });

  app.get('/api/admin/audit-logs', requireAuth, requireSuperAdmin, (req: AuthenticatedRequest, res: Response) => {
    const limitNum = Math.max(1, Math.min(250, Number(req.query.limit) || 100));
    const logs = db
      .prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?')
      .all(limitNum) as unknown as {
      id: number;
      actor_id: string | null;
      actor_username: string;
      actor_role: string;
      action: string;
      target: string | null;
      details: string | null;
      before_json: string | null;
      after_json: string | null;
      reason: string | null;
      ip_address: string | null;
      created_at: string;
    }[];

    res.json({
      ok: true,
      logs: logs.map((l) => ({
        id: l.id,
        actorUsername: l.actor_username,
        actorRole: l.actor_role,
        action: l.action,
        target: l.target,
        details: l.details,
        beforeJson: l.before_json,
        afterJson: l.after_json,
        reason: l.reason,
        ipAddress: l.ip_address,
        createdAt: l.created_at,
      })),
    });
  });

  // --- Academic Records Endpoints (Server-Side Permission Enforced) ---

  app.get('/api/records', requireAuth, requirePermission('canView'), (req: AuthenticatedRequest, res: Response) => {
    try {
      reconcileCohortDiscontinuations(req.authUser || null, extractClientIp(req));
    } catch {
      // non-fatal safeguard
    }
    const stuRows = db
      .prepare('SELECT id, data_json FROM students ORDER BY updated_at DESC')
      .all() as unknown as { id: string; data_json: string }[];
    const photoRows = db
      .prepare('SELECT student_id, updated_at FROM student_photos')
      .all() as unknown as { student_id: string; updated_at: string }[];
    const photoVersionByStudentId = new Map(
      photoRows.map((p) => [p.student_id, Date.parse(p.updated_at) || 1]),
    );
    const resRows = db
      .prepare('SELECT data_json FROM results ORDER BY updated_at DESC')
      .all() as unknown as { data_json: string }[];
    const logRows = db
      .prepare('SELECT * FROM sync_logs ORDER BY created_at DESC LIMIT 50')
      .all() as unknown as {
      id: string;
      course: string;
      batch: string;
      students_synced: number;
      note: string;
      status: 'Up to date' | 'Partial';
      synced_at: string;
    }[];

    const studentsList = stuRows.map((r) => {
      const parsed = JSON.parse(r.data_json) as Record<string, unknown>;
      const regVal = String(parsed.regNo || '').trim();
      parsed.regNo = regVal;
      parsed.regNoPending = !regVal;
      if (parsed.aadhaarMasked && !isMaskedAadhaarFormat(parsed.aadhaarMasked)) {
        parsed.aadhaarMasked = maskAadhaar(parsed.aadhaarMasked);
      }
      const photoVer = photoVersionByStudentId.get(r.id);
      if (photoVer) {
        parsed.passportPhotoUrl = `/api/students/${encodeURIComponent(r.id)}/photo?v=${photoVer}`;
      }
      return parsed;
    });

    res.json({
      ok: true,
      students: studentsList,
      results: resRows.map((r) => JSON.parse(r.data_json)),
      syncLogs: logRows.map((l) => ({
        id: l.id,
        course: l.course,
        batch: l.batch,
        studentsSynced: l.students_synced,
        note: l.note,
        status: l.status,
        syncedAt: l.synced_at,
      })),
    });
  });

  // --- Student Passport Photographs (Bulk by Reg.No & Single) ---

  const MAX_PHOTO_BYTES = 5 * 1024 * 1024; // 5 MB per photo
  const MAX_BULK_PHOTOS_PER_REQUEST = 40;

  function detectVerifiedImageMime(buf: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
    if (buf.length < 12) return null;
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'image/jpeg';
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return 'image/png';
    }
    // WebP: RIFF....WEBP
    if (
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP'
    ) {
      return 'image/webp';
    }
    return null;
  }

  function decodeBase64Image(raw: unknown): Buffer | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const base64Body = trimmed.includes(',') && trimmed.startsWith('data:')
      ? trimmed.slice(trimmed.indexOf(',') + 1)
      : trimmed;
    const cleaned = base64Body.replace(/\s+/g, '');
    if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
    try {
      return Buffer.from(cleaned, 'base64');
    } catch {
      return null;
    }
  }

  function sanitizeUploadFileName(raw: unknown): string {
    const base = String(raw ?? '')
      .replace(/\\/g, '/')
      .split('/')
      .pop() || '';
    return base.replace(/[\r\n\t\0]/g, '').trim().slice(0, 140);
  }

  app.post(
    '/api/students/photos/bulk',
    express.json({ limit: '35mb' }),
    requireAuth,
    (req: AuthenticatedRequest, res: Response) => {
      const actor = req.authUser!;
      if (actor.role !== 'super_admin' && !actor.permissions.canBulkUpload && !actor.permissions.canEdit) {
        res.status(403).json({
          ok: false,
          error: 'Bulk upload or Edit permission is required to upload student photographs.',
        });
        return;
      }

      const body = (req.body || {}) as {
        photos?: Array<{ fileName?: string; dataBase64?: string }>;
      };
      const items = Array.isArray(body.photos) ? body.photos : [];
      if (items.length === 0) {
        res.status(400).json({ ok: false, error: 'No image files provided.' });
        return;
      }
      if (items.length > MAX_BULK_PHOTOS_PER_REQUEST) {
        res.status(400).json({
          ok: false,
          error: `Please send at most ${MAX_BULK_PHOTOS_PER_REQUEST} images per batch.`,
        });
        return;
      }

      // Build lookup indexes of all active students by Reg.No and AP LAWCET Hall Ticket
      const activeRows = db
        .prepare('SELECT id, reg_no, data_json FROM students WHERE deleted = 0')
        .all() as unknown as { id: string; reg_no: string; data_json: string }[];

      type IndexedStudent = { id: string; regNo: string; fullName: string; data: Record<string, unknown> };
      const byRegNorm = new Map<string, IndexedStudent>();
      const byLawcetNorm = new Map<string, IndexedStudent>();

      for (const row of activeRows) {
        try {
          const data = JSON.parse(row.data_json) as Record<string, unknown>;
          const entry: IndexedStudent = {
            id: row.id,
            regNo: String(data.regNo || row.reg_no || '').trim(),
            fullName: String(data.fullName || '').trim(),
            data,
          };
          const normReg = entry.regNo.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
          if (normReg) byRegNorm.set(normReg, entry);

          const lawcet = String(data.lawcetHallTicket || '')
            .replace(/[^a-zA-Z0-9]/g, '')
            .toUpperCase();
          if (lawcet && !byLawcetNorm.has(lawcet)) {
            byLawcetNorm.set(lawcet, entry);
          }
        } catch {
          // ignore corrupted row
        }
      }

      const matched: Array<{
        fileName: string;
        studentId: string;
        regNo: string;
        fullName: string;
        matchedBy: 'regNo' | 'lawcetHallTicket';
        photoUrl: string;
        fileSize: number;
      }> = [];
      const unmatched: Array<{ fileName: string; stem: string; reason: string }> = [];
      const invalid: Array<{ fileName: string; reason: string }> = [];

      const now = new Date().toISOString();
      const nowMs = Date.now();

      runInTransaction(() => {
        const upsertPhotoStmt = db.prepare(`
          INSERT INTO student_photos (
            student_id, reg_no, file_name, mime_type, file_size, sha256, photo_blob, uploaded_by, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(student_id) DO UPDATE SET
            reg_no = excluded.reg_no,
            file_name = excluded.file_name,
            mime_type = excluded.mime_type,
            file_size = excluded.file_size,
            sha256 = excluded.sha256,
            photo_blob = excluded.photo_blob,
            uploaded_by = excluded.uploaded_by,
            updated_at = excluded.updated_at
        `);
        const updateStudentJsonStmt = db.prepare(
          'UPDATE students SET data_json = ?, updated_at = ? WHERE id = ?',
        );

        for (const item of items) {
          const fileName = sanitizeUploadFileName(item?.fileName) || 'unnamed';
          const buf = decodeBase64Image(item?.dataBase64);
          if (!buf || buf.length === 0) {
            invalid.push({ fileName, reason: 'Empty or unreadable image data.' });
            continue;
          }
          if (buf.length > MAX_PHOTO_BYTES) {
            invalid.push({ fileName, reason: 'File exceeds the 5 MB limit per photograph.' });
            continue;
          }
          const verifiedMime = detectVerifiedImageMime(buf);
          if (!verifiedMime) {
            invalid.push({
              fileName,
              reason: 'Unsupported format. Only valid JPG, PNG, or WebP images are accepted.',
            });
            continue;
          }

          // Derive student identifier from filename (strip final extension)
          const stem = fileName.replace(/\.[^.]+$/, '').trim();
          const normStem = stem.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();

          let target: IndexedStudent | undefined;
          let matchedBy: 'regNo' | 'lawcetHallTicket' = 'regNo';

          if (normStem && byRegNorm.has(normStem)) {
            target = byRegNorm.get(normStem);
            matchedBy = 'regNo';
          } else if (normStem && byLawcetNorm.has(normStem)) {
            target = byLawcetNorm.get(normStem);
            matchedBy = 'lawcetHallTicket';
          } else {
            // Fallback: look for an 8-14 digit register or hall ticket number inside filename
            const digitTokens = stem.match(/\d{8,14}/g) || [];
            for (const tok of digitTokens) {
              if (byRegNorm.has(tok)) {
                target = byRegNorm.get(tok);
                matchedBy = 'regNo';
                break;
              }
              if (byLawcetNorm.has(tok)) {
                target = byLawcetNorm.get(tok);
                matchedBy = 'lawcetHallTicket';
                break;
              }
            }
          }

          if (!target) {
            unmatched.push({
              fileName,
              stem,
              reason: 'No active student matched this Register Number (or AP LAWCET Hall Ticket).',
            });
            continue;
          }

          const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
          upsertPhotoStmt.run(
            target.id,
            target.regNo,
            fileName,
            verifiedMime,
            buf.length,
            sha256,
            buf,
            actor.username,
            now,
          );

          const photoUrl = `/api/students/${encodeURIComponent(target.id)}/photo?v=${nowMs}`;
          target.data.passportPhotoUrl = photoUrl;
          updateStudentJsonStmt.run(JSON.stringify(target.data), now, target.id);

          matched.push({
            fileName,
            studentId: target.id,
            regNo: target.regNo,
            fullName: target.fullName,
            matchedBy,
            photoUrl,
            fileSize: buf.length,
          });
        }

        if (matched.length > 0) {
          writeAuditLog({
            actorId: actor.id,
            actorUsername: actor.username,
            actorRole: actor.role,
            action: 'STUDENT_PHOTOS_BULK_UPLOADED',
            target: `${matched.length} photo(s)`,
            details: `Matched & saved ${matched.length} student photo(s); ${unmatched.length} unmatched, ${invalid.length} rejected.`,
            ipAddress: extractClientIp(req),
          });
        }
      });

      res.json({
        ok: true,
        matched,
        unmatched,
        invalid,
      });
    },
  );

  app.put(
    '/api/students/:id/photo',
    express.json({ limit: '8mb' }),
    requireAuth,
    requirePermission('canEdit'),
    (req: AuthenticatedRequest, res: Response) => {
      const actor = req.authUser!;
      const rawId = String(req.params.id || '').trim();
      if (!SAFE_ID_REGEX.test(rawId)) {
        res.status(400).json({ ok: false, error: 'Invalid student ID.' });
        return;
      }

      const row = db
        .prepare('SELECT id, reg_no, admission_no, data_json FROM students WHERE (id = ? OR reg_no = ?) AND deleted = 0 LIMIT 1')
        .get(rawId, rawId) as unknown as { id: string; reg_no: string | null; admission_no: string; data_json: string } | undefined;
      if (!row) {
        res.status(404).json({ ok: false, error: 'Student record not found.' });
        return;
      }

      const photoRegLabel = String(row.reg_no || '').trim();
      const body = (req.body || {}) as { fileName?: string; dataBase64?: string };
      const fileName = sanitizeUploadFileName(body.fileName) || `${photoRegLabel || row.admission_no || row.id}.jpg`;
      const buf = decodeBase64Image(body.dataBase64);
      if (!buf || buf.length === 0) {
        res.status(400).json({ ok: false, error: 'Empty or invalid image payload.' });
        return;
      }
      if (buf.length > MAX_PHOTO_BYTES) {
        res.status(400).json({ ok: false, error: 'Photograph must be 5 MB or smaller.' });
        return;
      }
      const verifiedMime = detectVerifiedImageMime(buf);
      if (!verifiedMime) {
        res.status(400).json({ ok: false, error: 'Only valid JPG, PNG, or WebP images are accepted.' });
        return;
      }

      const now = new Date().toISOString();
      const photoUrl = `/api/students/${encodeURIComponent(row.id)}/photo?v=${Date.now()}`;
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

      runInTransaction(() => {
        db.prepare(`
          INSERT INTO student_photos (
            student_id, reg_no, file_name, mime_type, file_size, sha256, photo_blob, uploaded_by, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(student_id) DO UPDATE SET
            reg_no = excluded.reg_no,
            file_name = excluded.file_name,
            mime_type = excluded.mime_type,
            file_size = excluded.file_size,
            sha256 = excluded.sha256,
            photo_blob = excluded.photo_blob,
            uploaded_by = excluded.uploaded_by,
            updated_at = excluded.updated_at
        `).run(row.id, photoRegLabel, fileName, verifiedMime, buf.length, sha256, buf, actor.username, now);

        const parsed = JSON.parse(row.data_json) as Record<string, unknown>;
        parsed.passportPhotoUrl = photoUrl;
        db.prepare('UPDATE students SET data_json = ?, updated_at = ? WHERE id = ?').run(
          JSON.stringify(parsed),
          now,
          row.id,
        );

        writeAuditLog({
          actorId: actor.id,
          actorUsername: actor.username,
          actorRole: actor.role,
          action: 'STUDENT_PHOTO_UPDATED',
          target: photoRegLabel || row.admission_no || row.id,
          details: `Uploaded passport photograph (${fileName}, ${Math.round(buf.length / 1024)} KB).`,
          ipAddress: extractClientIp(req),
        });
      });

      res.json({ ok: true, studentId: row.id, regNo: photoRegLabel, photoUrl });
    },
  );

  app.delete(
    '/api/students/:id/photo',
    requireAuth,
    requirePermission('canEdit'),
    (req: AuthenticatedRequest, res: Response) => {
      const actor = req.authUser!;
      const rawId = String(req.params.id || '').trim();
      if (!SAFE_ID_REGEX.test(rawId)) {
        res.status(400).json({ ok: false, error: 'Invalid student ID.' });
        return;
      }

      const row = db
        .prepare('SELECT id, reg_no, data_json FROM students WHERE id = ? OR reg_no = ? LIMIT 1')
        .get(rawId, rawId) as unknown as { id: string; reg_no: string; data_json: string } | undefined;

      runInTransaction(() => {
        if (row) {
          db.prepare('DELETE FROM student_photos WHERE student_id = ?').run(row.id);
          const parsed = JSON.parse(row.data_json) as Record<string, unknown>;
          if (typeof parsed.passportPhotoUrl === 'string' && parsed.passportPhotoUrl.startsWith('/api/students/')) {
            parsed.passportPhotoUrl = '';
            db.prepare('UPDATE students SET data_json = ?, updated_at = ? WHERE id = ?').run(
              JSON.stringify(parsed),
              new Date().toISOString(),
              row.id,
            );
          }
          writeAuditLog({
            actorId: actor.id,
            actorUsername: actor.username,
            actorRole: actor.role,
            action: 'STUDENT_PHOTO_DELETED',
            target: row.reg_no,
            details: 'Removed stored student passport photograph.',
            ipAddress: extractClientIp(req),
          });
        }
      });

      res.json({ ok: true });
    },
  );

  app.get('/api/students/:id/photo', requireAuth, requirePermission('canView'), (req: AuthenticatedRequest, res: Response) => {
    const rawId = String(req.params.id || '').trim();
    if (!SAFE_ID_REGEX.test(rawId)) {
      res.status(400).json({ ok: false, error: 'Invalid student ID.' });
      return;
    }
    const row = db
      .prepare('SELECT mime_type, photo_blob, updated_at FROM student_photos WHERE student_id = ? OR reg_no = ? LIMIT 1')
      .get(rawId, rawId) as unknown as { mime_type: string; photo_blob: Uint8Array; updated_at: string } | undefined;
    if (!row || !row.photo_blob) {
      res.status(404).json({ ok: false, error: 'Photograph not found.' });
      return;
    }
    const allowedMime =
      row.mime_type === 'image/jpeg' || row.mime_type === 'image/png' || row.mime_type === 'image/webp'
        ? row.mime_type
        : 'application/octet-stream';
    res.setHeader('Content-Type', allowedMime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(Buffer.from(row.photo_blob));
  });

  app.post('/api/students', requireAuth, requirePermission('canAdd'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    try {
      const rawBody = (req.body || {}) as Record<string, unknown>;
      const rawAadhaar = extractRawAadhaarInput(rawBody);
      const sanitized = sanitizeStudentRecord({ ...rawBody, deleted: false }, actor.id);
      let autoLinkedFees = 0;
      runInTransaction(() => {
        upsertStudentRow(sanitized, actor.id, { rawAadhaar, source: 'manual_add' });
        writeAuditLog({
          actorId: actor.id,
          actorUsername: actor.username,
          actorRole: actor.role,
          action: 'STUDENT_ADDED',
          target: String(sanitized.regNo || sanitized.admissionNo || sanitized.id),
          details: `Added student ${String(sanitized.fullName)} (${String(sanitized.course)} · ${String(sanitized.batch)}).`,
          ipAddress: extractClientIp(req),
        });

        const settings = getAutomationSettings();
        if (settings.prefs.autoLinkFeesOnStudentSave || rawAadhaar || sanitized.regNo) {
          if (sanitized.regNo) {
            autoLinkedFees += autoLinkUnmatchedFeesToStudents({
              triggerSource: 'student_add',
              actorUsername: actor.username,
              onlyRegNos: [String(sanitized.regNo)],
              ipAddress: extractClientIp(req),
            }).linkedCount;
          }
          autoLinkedFees += reconcileWaitingAadhaarFeeReviews({
            studentIds: [String(sanitized.id)],
            actorUsername: actor.username,
            ipAddress: extractClientIp(req),
            autoLinkNameThreshold: settings.prefs.autoLinkNameThreshold,
            walkinExactNameThreshold: settings.prefs.walkinExactNameThreshold,
            walkinConflictNameThreshold: settings.prefs.walkinConflictNameThreshold,
            walkinTypoNameThreshold: settings.prefs.walkinTypoNameThreshold,
          }).linkedCount;
        }

        ensureRegistrationsAndAllocateForStudents({
          studentIds: [String(sanitized.id)],
          actorUsername: actor.username,
        });
      });
      res.status(201).json({ ok: true, student: sanitized, autoLinkedFees });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: redactAadhaarInString(err instanceof Error ? err.message : 'Invalid student payload.'),
      });
    }
  });

  function preserveLockedDiscontinuedFields(sanitized: Record<string, unknown>): Record<string, unknown> {
    const existing = db
      .prepare('SELECT status, batch, data_json FROM students WHERE id = ?')
      .get(String(sanitized.id)) as unknown as { status: string; batch: string; data_json: string } | undefined;
    if (!existing) return sanitized;
    let prevData: Record<string, unknown> = {};
    try {
      prevData = JSON.parse(existing.data_json) as Record<string, unknown>;
    } catch {
      prevData = {};
    }
    let next = sanitized;
    if (existing.status === 'Discontinued' && next.status !== 'Discontinued') {
      next = {
        ...next,
        status: 'Discontinued',
        discontinuedReason: prevData.discontinuedReason || next.discontinuedReason || '',
        discontinuedSemester: Number(prevData.discontinuedSemester) || Number(next.discontinuedSemester) || 0,
      };
    }
    // Preserve shifted continuing batch for Readmitted / Transferred In students if bulk upload sends their old intake batch
    const prevTransfer = String(prevData.transferStatus || '');
    const prevOrigBatch = String(prevData.originalBatch || '');
    if (
      (prevTransfer === 'Readmitted' || prevTransfer === 'Transferred In') &&
      existing.batch &&
      prevOrigBatch &&
      existing.batch !== prevOrigBatch &&
      String(next.batch || '') === prevOrigBatch
    ) {
      next = {
        ...next,
        batch: existing.batch,
        originalBatch: prevOrigBatch,
      };
    }
    return next;
  }

  app.put('/api/students/:id', requireAuth, requirePermission('canEdit'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const targetId = sanitizeId(req.params.id);
    try {
      const existingRow = db
        .prepare('SELECT deleted, status FROM students WHERE id = ?')
        .get(targetId) as unknown as { deleted: number; status: string } | undefined;
      // Prevent bypassing canDelete permission by toggling `deleted` via edit route
      const preservedDeleted = existingRow ? existingRow.deleted === 1 : false;
      const rawBody = (req.body || {}) as Record<string, unknown>;
      const rawAadhaar = extractRawAadhaarInput(rawBody);
      const payload = {
        ...rawBody,
        id: targetId,
        deleted: preservedDeleted,
      };
      const sanitized = sanitizeStudentRecord(payload, actor.id);

      // Strict academic governance: Discontinued students cannot be manually changed to active/provisional
      if (existingRow && existingRow.status === 'Discontinued' && sanitized.status !== 'Discontinued') {
        writeAuditLog({
          actorId: actor.id,
          actorUsername: actor.username,
          actorRole: actor.role,
          action: 'DISCONTINUED_MANUAL_EDIT_BLOCKED',
          target: String(sanitized.regNo || sanitized.admissionNo || targetId),
          details: `Blocked manual attempt to change Discontinued student ${String(sanitized.fullName)} to ${String(sanitized.status)}.`,
          ipAddress: extractClientIp(req),
        });
        res.status(403).json({
          ok: false,
          error:
            'Manual status edit is disabled for Discontinued students. Upload a verified, original AKNU Readmission Order (PDF or scan) to change status to Provisional/Continuing.',
        });
        return;
      }

      let autoLinkedFees = 0;
      runInTransaction(() => {
        upsertStudentRow(sanitized, actor.id, { rawAadhaar, source: 'manual_edit' });
        writeAuditLog({
          actorId: actor.id,
          actorUsername: actor.username,
          actorRole: actor.role,
          action: 'STUDENT_UPDATED',
          target: String(sanitized.regNo || sanitized.admissionNo || targetId),
          details: `Updated student ${String(sanitized.fullName)} (status=${String(sanitized.status)}).`,
          ipAddress: extractClientIp(req),
        });

        const settings = getAutomationSettings();
        if (settings.prefs.autoLinkFeesOnStudentSave || rawAadhaar || sanitized.regNo) {
          if (sanitized.regNo) {
            autoLinkedFees += autoLinkUnmatchedFeesToStudents({
              triggerSource: 'student_update',
              actorUsername: actor.username,
              onlyRegNos: [String(sanitized.regNo)],
              ipAddress: extractClientIp(req),
            }).linkedCount;
          }
          autoLinkedFees += reconcileWaitingAadhaarFeeReviews({
            studentIds: [String(sanitized.id)],
            actorUsername: actor.username,
            ipAddress: extractClientIp(req),
            autoLinkNameThreshold: settings.prefs.autoLinkNameThreshold,
            walkinExactNameThreshold: settings.prefs.walkinExactNameThreshold,
            walkinConflictNameThreshold: settings.prefs.walkinConflictNameThreshold,
            walkinTypoNameThreshold: settings.prefs.walkinTypoNameThreshold,
          }).linkedCount;
        }

        ensureRegistrationsAndAllocateForStudents({
          studentIds: [String(sanitized.id)],
          actorUsername: actor.username,
        });
      });
      res.json({ ok: true, student: sanitized, autoLinkedFees });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: redactAadhaarInString(err instanceof Error ? err.message : 'Invalid student update.'),
      });
    }
  });

  app.delete('/api/students/:id', requireAuth, requirePermission('canDelete'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const targetId = sanitizeId(req.params.id);
    const existing = db.prepare('SELECT data_json FROM students WHERE id = ?').get(targetId) as
      | { data_json: string }
      | undefined;
    if (!existing) {
      res.status(404).json({ ok: false, error: 'Student not found.' });
      return;
    }

    const parsed = JSON.parse(existing.data_json) as Record<string, unknown>;
    parsed.deleted = true;

    runInTransaction(() => {
      upsertStudentRow(parsed, actor.id);
      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'STUDENT_DELETED',
        target: String(parsed.regNo || targetId),
        details: `Archived/removed student ${String(parsed.fullName || targetId)}.`,
        ipAddress: extractClientIp(req),
      });
    });

    res.json({ ok: true });
  });

  app.post('/api/students/batch-edit', requireAuth, requirePermission('canEdit'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const body = (req.body || {}) as { students?: unknown[]; reason?: string };
    if (!Array.isArray(body.students) || body.students.length === 0) {
      res.status(400).json({ ok: false, error: 'No students provided.' });
      return;
    }
    if (body.students.length > 2000) {
      res.status(400).json({ ok: false, error: 'Batch size exceeds 2000 students.' });
      return;
    }
    try {
      const rawItems = body.students.map((item) => (item || {}) as Record<string, unknown>);
      const rawAadhaars = rawItems.map((item) => extractRawAadhaarInput(item));
      const sanitizedList = rawItems.map((item) =>
        preserveLockedDiscontinuedFields(
          sanitizeStudentRecord({ ...item, deleted: false }, actor.id),
        ),
      );
      const beforeById = new Map<string, Record<string, unknown>>();
      const selectBeforeStmt = db.prepare('SELECT id, data_json FROM students WHERE id = ?');
      for (const s of sanitizedList) {
        const row = selectBeforeStmt.get(String(s.id)) as unknown as { id: string; data_json: string } | undefined;
        if (row?.data_json) {
          try {
            beforeById.set(String(s.id), JSON.parse(row.data_json) as Record<string, unknown>);
          } catch {
            // ignore malformed snapshot
          }
        }
      }
      const batchReason = truncateStr(body.reason || 'Data correction / standardization', 240);
      let automationRunId: string | null = null;
      let autoLinkedFees = 0;
      const touchedIds = sanitizedList.map((s) => String(s.id));

      runInTransaction(() => {
        sanitizedList.forEach((s, idx) => {
          upsertStudentRow(s, actor.id, { rawAadhaar: rawAadhaars[idx], source: 'batch_edit' });
        });
        writeAuditLog({
          actorId: actor.id,
          actorUsername: actor.username,
          actorRole: actor.role,
          action: 'STUDENTS_BATCH_EDITED',
          target: `${sanitizedList.length} records`,
          details: batchReason,
          ipAddress: extractClientIp(req),
        });

        const journalItems: AutomationRunItemInput[] = [];
        for (const s of sanitizedList) {
          const prev = beforeById.get(String(s.id));
          if (!prev) continue;
          journalItems.push({
            entityType: 'student',
            entityId: String(s.id),
            entityLabel: `${String(s.regNo || s.admissionNo || '')} · ${String(s.fullName || '')}`,
            actionLabel: batchReason,
            beforeData: prev,
            afterData: s,
          });
        }
        if (journalItems.length > 0) {
          const run = recordAutomationRun({
            jobKey: 'batch_student_edit',
            title: batchReason,
            triggerSource: 'batch_edit',
            actorUsername: actor.username,
            summary: `Updated ${journalItems.length} student record(s): ${batchReason}`,
            items: journalItems,
            ipAddress: extractClientIp(req),
          });
          automationRunId = run?.id ?? null;
        }

        const settings = getAutomationSettings();
        const touchedRegNos = sanitizedList.map((s) => String(s.regNo || '')).filter(Boolean);
        const hasAnyAadhaar = rawAadhaars.some(Boolean);
        if (settings.prefs.autoLinkFeesOnStudentSave || hasAnyAadhaar || touchedRegNos.length > 0) {
          if (touchedRegNos.length > 0) {
            autoLinkedFees += autoLinkUnmatchedFeesToStudents({
              triggerSource: 'student_batch_edit',
              actorUsername: actor.username,
              onlyRegNos: touchedRegNos,
              ipAddress: extractClientIp(req),
            }).linkedCount;
          }
          autoLinkedFees += reconcileWaitingAadhaarFeeReviews({
            studentIds: touchedIds,
            actorUsername: actor.username,
            ipAddress: extractClientIp(req),
            autoLinkNameThreshold: settings.prefs.autoLinkNameThreshold,
            walkinExactNameThreshold: settings.prefs.walkinExactNameThreshold,
            walkinConflictNameThreshold: settings.prefs.walkinConflictNameThreshold,
            walkinTypoNameThreshold: settings.prefs.walkinTypoNameThreshold,
          }).linkedCount;
        }

        ensureRegistrationsAndAllocateForStudents({
          studentIds: touchedIds,
          actorUsername: actor.username,
        });
      });
      res.json({ ok: true, count: sanitizedList.length, automationRunId, autoLinkedFees });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: redactAadhaarInString(err instanceof Error ? err.message : 'Batch edit failed.'),
      });
    }
  });

  app.post('/api/students/bulk-import', requireAuth, requirePermission('canBulkUpload'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const body = (req.body || {}) as { students?: unknown[] };
    if (!Array.isArray(body.students) || body.students.length === 0) {
      res.status(400).json({ ok: false, error: 'No student rows provided for bulk import.' });
      return;
    }
    if (body.students.length > 5000) {
      res.status(400).json({ ok: false, error: 'Bulk upload limit is 5000 students per request.' });
      return;
    }
    try {
      const rawItems = body.students.map((item) => (item || {}) as Record<string, unknown>);
      const rawAadhaars = rawItems.map((item) => extractRawAadhaarInput(item));
      const sanitizedList = rawItems.map((item) =>
        preserveLockedDiscontinuedFields(sanitizeStudentRecord(item, actor.id)),
      );
      let autoLinkedFees = 0;
      const importedIds = sanitizedList.map((s) => String(s.id));

      runInTransaction(() => {
        sanitizedList.forEach((s, idx) => {
          upsertStudentRow(s, actor.id, { rawAadhaar: rawAadhaars[idx], source: 'bulk_import' });
        });
        writeAuditLog({
          actorId: actor.id,
          actorUsername: actor.username,
          actorRole: actor.role,
          action: 'STUDENTS_BULK_IMPORTED',
          target: `${sanitizedList.length} students`,
          details: `Bulk uploaded ${sanitizedList.length} student record(s).`,
          ipAddress: extractClientIp(req),
        });

        const settings = getAutomationSettings();
        const touchedRegNos = sanitizedList.map((s) => String(s.regNo || '')).filter(Boolean);
        const hasAnyAadhaar = rawAadhaars.some(Boolean);
        if (settings.prefs.autoLinkFeesOnStudentSave || hasAnyAadhaar || touchedRegNos.length > 0) {
          autoLinkedFees += autoLinkUnmatchedFeesToStudents({
            triggerSource: 'student_bulk_import',
            actorUsername: actor.username,
            onlyRegNos: touchedRegNos,
            ipAddress: extractClientIp(req),
          }).linkedCount;
          autoLinkedFees += reconcileWaitingAadhaarFeeReviews({
            studentIds: importedIds,
            actorUsername: actor.username,
            ipAddress: extractClientIp(req),
            autoLinkNameThreshold: settings.prefs.autoLinkNameThreshold,
            walkinExactNameThreshold: settings.prefs.walkinExactNameThreshold,
            walkinConflictNameThreshold: settings.prefs.walkinConflictNameThreshold,
            walkinTypoNameThreshold: settings.prefs.walkinTypoNameThreshold,
          }).linkedCount;
        }

        ensureRegistrationsAndAllocateForStudents({
          studentIds: importedIds,
          actorUsername: actor.username,
        });
      });
      res.json({ ok: true, count: sanitizedList.length, autoLinkedFees });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: redactAadhaarInString(err instanceof Error ? err.message : 'Bulk student import failed.'),
      });
    }
  });

  // --- Stage 1 Identity, Aadhaar & First-Year Bulk Upload Routes ---

  app.get('/api/system/aadhaar-key-status', requireAuth, requirePermission('canView'), (_req: Request, res: Response) => {
    res.json({ ok: true, configured: isAadhaarKeyConfigured() });
  });

  app.get('/api/students/:id/identifiers', requireAuth, requirePermission('canView'), (req: AuthenticatedRequest, res: Response) => {
    const rawId = String(req.params.id || '').trim();
    if (!SAFE_ID_REGEX.test(rawId)) {
      res.status(400).json({ ok: false, error: 'Invalid student ID.' });
      return;
    }
    const summary = getStudentIdentifiersMasked(rawId);
    if (!summary) {
      res.status(404).json({ ok: false, error: 'Student not found.' });
      return;
    }
    res.json({ ok: true, ...summary });
  });

  app.post('/api/students/:id/aadhaar/reveal', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const rawId = String(req.params.id || '').trim();
    if (!SAFE_ID_REGEX.test(rawId)) {
      res.status(400).json({ ok: false, error: 'Invalid student ID.' });
      return;
    }
    try {
      const body = (req.body || {}) as { reason?: string };
      const revealed = revealStudentAadhaar({
        studentId: rawId,
        reason: typeof body.reason === 'string' ? body.reason : '',
        actor,
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true, ...revealed });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to reveal Aadhaar.';
      const status = msg.startsWith('FORBIDDEN:')
        ? 403
        : msg.startsWith('NOT_FOUND:')
          ? 404
          : 400;
      res.status(status).json({
        ok: false,
        error: redactAadhaarInString(msg.replace(/^(FORBIDDEN|NOT_FOUND|BAD_REQUEST):\s*/, '')),
      });
    }
  });

  app.delete('/api/students/:id/aadhaar', requireAuth, requirePermission('canEdit'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const rawId = String(req.params.id || '').trim();
    if (!SAFE_ID_REGEX.test(rawId)) {
      res.status(400).json({ ok: false, error: 'Invalid student ID.' });
      return;
    }
    try {
      const body = (req.body || {}) as { reason?: string };
      const out = deleteStudentAadhaar({
        studentId: rawId,
        reason: typeof body.reason === 'string' ? body.reason : '',
        actor,
        ipAddress: extractClientIp(req),
      });
      res.json(out);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete Aadhaar.';
      const status = msg.startsWith('NOT_FOUND:') ? 404 : 400;
      res.status(status).json({
        ok: false,
        error: redactAadhaarInString(msg.replace(/^(NOT_FOUND|BAD_REQUEST):\s*/, '')),
      });
    }
  });

  app.get('/api/students/first-year/batches', requireAuth, requirePermission('canView'), (_req: Request, res: Response) => {
    try {
      const batches = listFirstYearUploadBatches();
      res.json({ ok: true, batches });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactAadhaarInString(err instanceof Error ? err.message : 'Failed to load batches.'),
      });
    }
  });

  app.post('/api/students/first-year/preview', requireAuth, requirePermission('canBulkUpload'), (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = (req.body || {}) as { rows?: FirstYearRawInputRow[] };
      if (!Array.isArray(body.rows) || body.rows.length === 0) {
        res.status(400).json({ ok: false, error: 'No rows provided for preview.' });
        return;
      }
      if (body.rows.length > 5000) {
        res.status(400).json({ ok: false, error: 'First-year preview limit is 5000 rows per upload.' });
        return;
      }
      const preview = previewFirstYearStudents(body.rows);
      // Strip transient raw Aadhaar before returning preview payload
      const safeRows = preview.rows.map((r) => {
        const { _rawAadhaar: _drop, ...safe } = r as typeof r & { _rawAadhaar?: string };
        void _drop;
        return safe;
      });
      res.json({ ok: true, preview: { ...preview, rows: safeRows } });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: redactAadhaarInString(err instanceof Error ? err.message : 'First-year preview failed.'),
      });
    }
  });

  app.post('/api/students/first-year/import', requireAuth, requirePermission('canBulkUpload'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    try {
      const body = (req.body || {}) as {
        rows?: FirstYearRawInputRow[];
        fileName?: string;
        skipInvalidAndDuplicates?: boolean;
      };
      if (!Array.isArray(body.rows) || body.rows.length === 0) {
        res.status(400).json({ ok: false, error: 'No rows provided for first-year import.' });
        return;
      }
      const settings = getAutomationSettings();
      const result = importFirstYearStudents({
        rows: body.rows,
        fileName: body.fileName,
        skipInvalidAndDuplicates: Boolean(body.skipInvalidAndDuplicates),
        actor,
        ipAddress: extractClientIp(req),
        autoLinkNameThreshold: settings.prefs.autoLinkNameThreshold,
        walkinExactNameThreshold: settings.prefs.walkinExactNameThreshold,
        walkinConflictNameThreshold: settings.prefs.walkinConflictNameThreshold,
        walkinTypoNameThreshold: settings.prefs.walkinTypoNameThreshold,
      });
      res.status(201).json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: redactAadhaarInString(err instanceof Error ? err.message : 'First-year import failed.'),
      });
    }
  });

  app.post('/api/students/first-year/undo/:batchId', requireAuth, requirePermission('canBulkUpload'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    try {
      const batchId = sanitizeId(req.params.batchId);
      const body = (req.body || {}) as { reason?: string };
      const out = undoFirstYearUploadBatch({
        batchId,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        actor,
        ipAddress: extractClientIp(req),
      });
      res.json(out);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to undo first-year upload batch.';
      const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
      res.status(status).json({
        ok: false,
        error: redactAadhaarInString(msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '')),
      });
    }
  });

  // --- Stage 2 Bulk Register Number Mapping Routes ---

  app.get('/api/students/reg-no-mapping/batches', requireAuth, requirePermission('canView'), (_req: Request, res: Response) => {
    try {
      const batches = listRegNoMappingBatches();
      res.json({ ok: true, batches });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactAadhaarInString(err instanceof Error ? err.message : 'Failed to load register-number mapping batches.'),
      });
    }
  });

  app.post('/api/students/reg-no-mapping/preview', requireAuth, requirePermission('canBulkUpload'), (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = (req.body || {}) as { rows?: RegNoMappingRawRow[] };
      if (!Array.isArray(body.rows) || body.rows.length === 0) {
        res.status(400).json({ ok: false, error: 'No rows provided for register-number mapping preview.' });
        return;
      }
      if (body.rows.length > 5000) {
        res.status(400).json({ ok: false, error: 'Register-number mapping limit is 5000 rows per upload.' });
        return;
      }
      const preview = previewRegNoMappings(body.rows);
      res.json({ ok: true, preview });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: redactAadhaarInString(err instanceof Error ? err.message : 'Register-number mapping preview failed.'),
      });
    }
  });

  app.post('/api/students/reg-no-mapping/apply', requireAuth, requirePermission('canBulkUpload'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    try {
      const body = (req.body || {}) as {
        rows?: RegNoMappingRawRow[];
        fileName?: string;
      };
      if (!Array.isArray(body.rows) || body.rows.length === 0) {
        res.status(400).json({ ok: false, error: 'No rows provided for register-number mapping.' });
        return;
      }
      if (body.rows.length > 5000) {
        res.status(400).json({ ok: false, error: 'Register-number mapping limit is 5000 rows per upload.' });
        return;
      }
      const settings = getAutomationSettings();
      const result = applyRegNoMappings({
        rows: body.rows,
        fileName: body.fileName,
        actor,
        ipAddress: extractClientIp(req),
        autoLinkNameThreshold: settings.prefs.autoLinkNameThreshold,
        walkinExactNameThreshold: settings.prefs.walkinExactNameThreshold,
        walkinConflictNameThreshold: settings.prefs.walkinConflictNameThreshold,
        walkinTypoNameThreshold: settings.prefs.walkinTypoNameThreshold,
      });
      res.status(201).json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: redactAadhaarInString(err instanceof Error ? err.message : 'Failed to apply register-number mappings.'),
      });
    }
  });

  app.post('/api/students/reg-no-mapping/undo/:batchId', requireAuth, requirePermission('canBulkUpload'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    try {
      const batchId = sanitizeId(req.params.batchId);
      const body = (req.body || {}) as { reason?: string };
      const out = undoRegNoMappingBatch({
        batchId,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        actor,
        ipAddress: extractClientIp(req),
      });
      res.json(out);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to undo register-number mapping batch.';
      const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
      res.status(status).json({
        ok: false,
        error: redactAadhaarInString(msg.replace(/^(NOT_FOUND|CONFLICT|BAD_REQUEST):\s*/, '')),
      });
    }
  });

  app.post('/api/results/save-manual', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const body = (req.body || {}) as { student?: Record<string, unknown>; papers?: unknown[] };
    if (!body.student || !Array.isArray(body.papers) || body.papers.length === 0) {
      res.status(400).json({ ok: false, error: 'Student and at least one paper result are required.' });
      return;
    }

    try {
      const sanitizedStudent = preserveLockedDiscontinuedFields(
        sanitizeStudentRecord(body.student, actor.id),
      );
      const sanitizedPapers = body.papers.map((p) =>
        sanitizeResultRecord((p || {}) as Record<string, unknown>, actor.id),
      );

      // Granular check: check whether any paper already exists in DB (needs canEdit) vs new (needs canAdd)
      if (actor.role !== 'super_admin') {
        const checkStmt = db.prepare('SELECT id FROM results WHERE id = ?');
        let hasNew = false;
        let hasExisting = false;
        for (const p of sanitizedPapers) {
          if (checkStmt.get(String(p.id))) hasExisting = true;
          else hasNew = true;
        }
        if (hasNew && !actor.permissions.canAdd) {
          res.status(403).json({
            ok: false,
            error: 'Access denied: you do not have permission to add new examination results.',
          });
          return;
        }
        if (hasExisting && !actor.permissions.canEdit) {
          res.status(403).json({
            ok: false,
            error: 'Access denied: you do not have permission to edit existing examination results.',
          });
          return;
        }
      }

      let autoLinkedExams = 0;
      runInTransaction(() => {
        upsertStudentRow(sanitizedStudent, actor.id);
        for (const p of sanitizedPapers) {
          upsertResultRow(p, actor.id);
        }
        autoLinkedExams = autoLinkExamSchedulesFromResults(
          sanitizedPapers.map((p) => ({
            course: String(sanitizedStudent.course || ''),
            batch: String(sanitizedStudent.batch || ''),
            semester: Number(p.semester) || 0,
            candidateDateIso: parseExactResultDateIso(p.resultDate) || parseExactResultDateIso(p.clearedDate),
          })),
          actor,
          extractClientIp(req),
        );
        writeAuditLog({
          actorId: actor.id,
          actorUsername: actor.username,
          actorRole: actor.role,
          action: 'RESULTS_SAVED',
          target: String(sanitizedStudent.regNo),
          details: `Saved ${sanitizedPapers.length} paper result(s) for ${String(sanitizedStudent.fullName)}.`,
          ipAddress: extractClientIp(req),
        });
      });
      try {
        recomputeBatchSemesterProgress(actor.username);
      } catch {
        // non-fatal safeguard
      }
      res.json({ ok: true, count: sanitizedPapers.length, autoLinkedExams });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : 'Unable to save results.' });
    }
  });

  app.post('/api/results/bulk-import', requireAuth, requirePermission('canBulkUpload'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const body = (req.body || {}) as { students?: unknown[]; papers?: unknown[] };
    const studentsList = Array.isArray(body.students) ? body.students : [];
    const papersList = Array.isArray(body.papers) ? body.papers : [];
    if (papersList.length === 0) {
      res.status(400).json({ ok: false, error: 'No paper results provided.' });
      return;
    }
    if (studentsList.length > 5000 || papersList.length > 25000) {
      res.status(400).json({ ok: false, error: 'Bulk upload exceeds maximum batch size.' });
      return;
    }

    try {
      const sanitizedStudents = studentsList.map((s) =>
        preserveLockedDiscontinuedFields(
          sanitizeStudentRecord((s || {}) as Record<string, unknown>, actor.id),
        ),
      );
      const sanitizedPapers = papersList.map((p) =>
        sanitizeResultRecord((p || {}) as Record<string, unknown>, actor.id),
      );

      let autoLinkedExams = 0;
      runInTransaction(() => {
        for (const s of sanitizedStudents) upsertStudentRow(s, actor.id);
        for (const p of sanitizedPapers) upsertResultRow(p, actor.id);

        const stuByReg = new Map<string, { course: string; batch: string }>();
        const stuById = new Map<string, { course: string; batch: string }>();
        for (const s of sanitizedStudents) {
          const info = { course: String(s.course || ''), batch: String(s.batch || '') };
          if (s.regNo) stuByReg.set(String(s.regNo), info);
          if (s.id) stuById.set(String(s.id), info);
        }
        const linkEntries: Array<{ course: string; batch: string; semester: number; candidateDateIso?: string | null }> = [];
        for (const p of sanitizedPapers) {
          const stuInfo = stuById.get(String(p.studentId || '')) || stuByReg.get(String(p.regNo || ''));
          if (stuInfo && stuInfo.course && stuInfo.batch) {
            linkEntries.push({
              course: stuInfo.course,
              batch: stuInfo.batch,
              semester: Number(p.semester) || 0,
              candidateDateIso: parseExactResultDateIso(p.resultDate) || parseExactResultDateIso(p.clearedDate),
            });
          }
        }
        autoLinkedExams = autoLinkExamSchedulesFromResults(linkEntries, actor, extractClientIp(req));

        writeAuditLog({
          actorId: actor.id,
          actorUsername: actor.username,
          actorRole: actor.role,
          action: 'RESULTS_BULK_IMPORTED',
          target: `${sanitizedPapers.length} papers`,
          details: `Bulk uploaded ${sanitizedPapers.length} paper result(s) across ${sanitizedStudents.length} updated student record(s).`,
          ipAddress: extractClientIp(req),
        });
      });
      let cohortAutoDiscontinued = 0;
      try {
        cohortAutoDiscontinued = reconcileCohortDiscontinuations(actor, extractClientIp(req));
      } catch {
        // non-fatal safeguard
      }
      try {
        recomputeBatchSemesterProgress(actor.username);
      } catch {
        // non-fatal safeguard
      }
      res.json({ ok: true, count: sanitizedPapers.length, autoLinkedExams, cohortAutoDiscontinued });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : 'Bulk results import failed.' });
    }
  });

  app.post('/api/aknu/save', requireAuth, requirePermission('canAknuSync'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const body = (req.body || {}) as { student?: Record<string, unknown>; papers?: unknown[] };
    if (!body.student) {
      res.status(400).json({ ok: false, error: 'Student payload is required.' });
      return;
    }
    try {
      const sanitizedStudent = sanitizeStudentRecord(body.student, actor.id);
      const papersRaw = Array.isArray(body.papers) ? body.papers : [];
      const sanitizedPapers = papersRaw.map((p) =>
        sanitizeResultRecord((p || {}) as Record<string, unknown>, actor.id),
      );

      let savedCount = 0;
      let protectedCount = 0;
      let autoLinkedExams = 0;
      runInTransaction(() => {
        upsertStudentRow(sanitizedStudent, actor.id);
        for (const p of sanitizedPapers) {
          const wrote = upsertAknuResultNonDestructive(p, actor.id);
          if (wrote) savedCount++;
          else protectedCount++;
        }
        autoLinkedExams = autoLinkExamSchedulesFromResults(
          sanitizedPapers.map((p) => ({
            course: String(sanitizedStudent.course || ''),
            batch: String(sanitizedStudent.batch || ''),
            semester: Number(p.semester) || 0,
            candidateDateIso: parseExactResultDateIso(p.resultDate) || parseExactResultDateIso(p.clearedDate),
          })),
          actor,
          extractClientIp(req),
        );
        writeAuditLog({
          actorId: actor.id,
          actorUsername: actor.username,
          actorRole: actor.role,
          action: 'AKNU_STUDENT_SAVED',
          target: String(sanitizedStudent.regNo),
          details: `Synced ${savedCount} paper(s) from AKNU for ${String(sanitizedStudent.fullName)}${
            protectedCount > 0 ? ` (${protectedCount} archived Pass paper(s) preserved)` : ''
          }.`,
          ipAddress: extractClientIp(req),
        });
      });
      let autoRevalOpened = 0;
      try {
        const stuCKey = courseKeyOf(String(sanitizedStudent.course || ''), String(sanitizedStudent.regNo || ''));
        if (stuCKey === 'LLB' || stuCKey === 'BALLB') {
          const rvEntries = sanitizedPapers
            .map((p) => {
              const rDate =
                parseExactResultDateIso(p.resultDate) || parseExactResultDateIso(p.clearedDate) || '';
              return {
                courseKey: stuCKey,
                semester: Number(p.semester) || 0,
                sessionLabel: String(p.session || ''),
                resultDate: rDate,
              };
            })
            .filter((e) => e.semester >= 1 && Boolean(e.resultDate));
          if (rvEntries.length > 0) {
            const rvRes = ensureAutoRevaluationFromResults({
              entries: rvEntries,
              actorUsername: actor.username,
            });
            autoRevalOpened = rvRes.created + rvRes.updated;
          }
        }
      } catch {
        // non-fatal safeguard
      }
      try {
        recomputeBatchSemesterProgress(actor.username);
      } catch {
        // non-fatal safeguard
      }
      res.json({
        ok: true,
        savedPapers: savedCount,
        protectedPapers: protectedCount,
        autoLinkedExams,
        autoRevalOpened,
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : 'Failed to save AKNU data.' });
    }
  });

  app.post('/api/sync-logs', requireAuth, requirePermission('canAknuSync'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const body = (req.body || {}) as {
      id?: string;
      course?: string;
      batch?: string;
      studentsSynced?: number;
      note?: string;
      status?: string;
      syncedAt?: string;
    };
    const id = sanitizeId(body.id || `sync_${Date.now()}`);
    const status = body.status === 'Partial' ? 'Partial' : 'Up to date';
    const now = new Date().toISOString();

    db.prepare(`
      INSERT OR REPLACE INTO sync_logs (id, course, batch, students_synced, note, status, synced_at, owner_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      truncateStr(body.course || 'All courses', 60),
      truncateStr(body.batch || 'All batches', 32),
      Number(body.studentsSynced) || 0,
      truncateStr(body.note || '', 160),
      status,
      truncateStr(body.syncedAt || 'Just now', 40),
      actor.id,
      now,
    );

    res.status(201).json({ ok: true, id });
  });

  // --- Exam Fees Sync & Query Routes (Fee Counter Integration) ---

  function verifyExamFeeApiKey(req: Request): { ok: true } | { ok: false; status: number; error: string } {
    if (!EXAM_FEE_API_KEY) {
      return {
        ok: false,
        status: 503,
        error: 'EXAM_FEE_API_KEY is not configured in .env on the server.',
      };
    }
    const provided = String(req.headers['x-api-key'] || '').trim();
    if (!provided) {
      return { ok: false, status: 401, error: 'Missing X-API-Key header.' };
    }
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(EXAM_FEE_API_KEY, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, status: 401, error: 'Invalid X-API-Key.' };
    }
    return { ok: true };
  }

  registerExamFeeRoutes({
    app,
    requireAuth,
    requirePermission,
    extractClientIp,
    verifyExamFeeApiKey,
  });

  app.get(
    '/api/exams/live-events',
    requireAuth,
    requirePermission('canView'),
    (_req: AuthenticatedRequest, res: Response) => {
      subscribeExamLiveEvents(res);
    },
  );

  // --- University Readmission & On-TC Order Processing Routes ---

  app.post(
    '/api/readmissions/parse',
    requireAuth,
    express.json({ limit: '18mb' }),
    async (req: AuthenticatedRequest, res: Response) => {
      const actor = req.authUser!;
      if (
        actor.role !== 'super_admin' &&
        !actor.permissions.canEdit &&
        !actor.permissions.canBulkUpload
      ) {
        res.status(403).json({
          ok: false,
          error: 'Access denied: Edit or Bulk Upload permission is required to process readmission orders.',
        });
        return;
      }

      const body = (req.body || {}) as {
        fileName?: string;
        mimeType?: string;
        dataBase64?: string;
        defaultAcademicYear?: string;
        mode?: string;
      };

      const mode: 'offline-ollama' | 'offline-fast' =
        body.mode === 'offline-fast' ? 'offline-fast' : 'offline-ollama';

      try {
        const order = await parseReadmissionDocument({
          fileName: String(body.fileName || ''),
          mimeType: String(body.mimeType || ''),
          dataBase64: String(body.dataBase64 || ''),
          defaultAcademicYear: body.defaultAcademicYear ? String(body.defaultAcademicYear) : undefined,
          mode,
        });

        const summary = order.pipelineSummary;
        writeAuditLog({
          actorId: actor.id,
          actorUsername: actor.username,
          actorRole: actor.role,
          action: 'READMISSION_ORDER_PARSED',
          target: truncateStr(order.orderNo || order.sourceFileName || 'document', 120),
          details: truncateStr(
            `Parsed ${order.entries.length} row(s) via ${order.parserUsed} for AY ${order.academicYear}` +
              (summary
                ? ` · Ollama=${summary.ollamaStatus}${summary.ollamaRefinedRows ? ` (${summary.ollamaRefinedRows} refined)` : ''}` +
                  ` · Corrections=${summary.correctionsApplied} · Flagged=${summary.flaggedRowCount}`
                : '') +
              '.',
            380,
          ),
          ipAddress: extractClientIp(req),
        });

        res.json({ ok: true, order });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unable to extract readmission order.';
        res.status(400).json({ ok: false, error: message });
      }
    },
  );

  const ALLOWED_ARCHIVE_MIMES = new Set([
    'application/pdf',
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/webp',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel',
    'text/csv',
    'application/csv',
  ]);
  const MAX_ARCHIVE_FILE_BYTES = 12 * 1024 * 1024;

  function inferSafeArchiveMime(rawMime: string, fileName: string): string {
    const m = rawMime.trim().toLowerCase();
    if (ALLOWED_ARCHIVE_MIMES.has(m)) return m === 'image/jpg' ? 'image/jpeg' : m;
    const ext = fileName.toLowerCase().split('.').pop() || '';
    if (ext === 'pdf') return 'application/pdf';
    if (ext === 'png') return 'image/png';
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if (ext === 'xls') return 'application/vnd.ms-excel';
    if (ext === 'csv') return 'text/csv';
    return '';
  }

  function mapSavedOrderRow(row: Record<string, unknown>) {
    let entries: unknown[] = [];
    let appliedRegNos: string[] = [];
    try {
      entries = JSON.parse(String(row.entries_json || '[]')) as unknown[];
    } catch {
      entries = [];
    }
    try {
      appliedRegNos = JSON.parse(String(row.applied_reg_nos_json || '[]')) as string[];
    } catch {
      appliedRegNos = [];
    }
    return {
      id: String(row.id || ''),
      orderNo: String(row.order_no || ''),
      orderDate: String(row.order_date || ''),
      academicYear: String(row.academic_year || ''),
      subject: String(row.subject || ''),
      parserUsed: String(row.parser_used || 'local-pdf'),
      sourceFileName: String(row.source_file_name || ''),
      sourceMimeType: String(row.source_mime_type || ''),
      sourceFileSize: Number(row.source_file_size) || 0,
      sourceFileSha256: String(row.source_file_sha256 || ''),
      orderVerified: Number(row.order_verified) === 1,
      hasFileCopy: Number(row.source_file_size) > 0,
      entries,
      appliedRegNos,
      updatedCount: Number(row.updated_count) || 0,
      addedCount: Number(row.added_count) || 0,
      appliedByUsername: String(row.applied_by_username || ''),
      createdAt: String(row.created_at || ''),
    };
  }

  app.get('/api/readmissions/orders', requireAuth, requirePermission('canView'), (_req: AuthenticatedRequest, res: Response) => {
    const rows = db
      .prepare(
        `SELECT id, order_no, order_date, academic_year, subject, parser_used,
                source_file_name, source_mime_type, source_file_size,
                source_file_sha256, order_verified,
                entries_json, applied_reg_nos_json, updated_count, added_count,
                applied_by_username, created_at
         FROM readmission_orders
         ORDER BY created_at DESC
         LIMIT 200`,
      )
      .all() as unknown as Record<string, unknown>[];

    res.json({
      ok: true,
      orders: rows.map(mapSavedOrderRow),
    });
  });

  app.get('/api/readmissions/orders/:id/file', requireAuth, requirePermission('canView'), (req: AuthenticatedRequest, res: Response) => {
    const orderId = sanitizeId(req.params.id);
    const row = db
      .prepare(
        `SELECT source_file_name, source_mime_type, source_file_blob
         FROM readmission_orders
         WHERE id = ?`,
      )
      .get(orderId) as unknown as
      | {
          source_file_name: string;
          source_mime_type: string;
          source_file_blob: Uint8Array | Buffer | null;
        }
      | undefined;

    if (!row || !row.source_file_blob || row.source_file_blob.byteLength === 0) {
      res.status(404).json({ ok: false, error: 'Order document copy not found.' });
      return;
    }

    const mime = inferSafeArchiveMime(row.source_mime_type || '', row.source_file_name || '') || 'application/octet-stream';
    const safeName =
      String(row.source_file_name || 'readmission-order')
        .replace(/[^A-Za-z0-9._ -]/g, '_')
        .slice(0, 120) || 'readmission-order';
    const asDownload = req.query.download === '1' || req.query.download === 'true';
    const disposition = asDownload ? 'attachment' : 'inline';

    res.setHeader('Content-Type', mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);
    res.send(Buffer.from(row.source_file_blob));
  });

  app.delete('/api/readmissions/orders/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    if (actor.role !== 'super_admin' && !actor.permissions.canDelete) {
      res.status(403).json({
        ok: false,
        error: 'Access denied: Delete permission is required to remove saved university orders.',
      });
      return;
    }
    const orderId = sanitizeId(req.params.id);
    const existing = db
      .prepare('SELECT id, order_no, source_file_name FROM readmission_orders WHERE id = ?')
      .get(orderId) as unknown as { id: string; order_no: string; source_file_name: string } | undefined;
    if (!existing) {
      res.status(404).json({ ok: false, error: 'Saved readmission order not found.' });
      return;
    }
    db.prepare('DELETE FROM readmission_orders WHERE id = ?').run(orderId);
    writeAuditLog({
      actorId: actor.id,
      actorUsername: actor.username,
      actorRole: actor.role,
      action: 'READMISSION_ORDER_DELETED',
      target: truncateStr(existing.order_no || existing.source_file_name || orderId, 120),
      details: 'Removed saved university readmission order copy from archive.',
      ipAddress: extractClientIp(req),
    });
    res.json({ ok: true, id: orderId });
  });

  app.post(
    '/api/readmissions/apply',
    requireAuth,
    express.json({ limit: '18mb' }),
    async (req: AuthenticatedRequest, res: Response) => {
      const actor = req.authUser!;
      if (
        actor.role !== 'super_admin' &&
        !actor.permissions.canEdit &&
        !actor.permissions.canBulkUpload
      ) {
        res.status(403).json({
          ok: false,
          error: 'Access denied: Edit or Bulk Upload permission is required to apply readmission updates.',
        });
        return;
      }

      const body = (req.body || {}) as {
        orderNo?: string;
        orderDate?: string;
        academicYear?: string;
        subject?: string;
        parserUsed?: string;
        entries?: unknown[];
        sourceFile?: {
          fileName?: string;
          mimeType?: string;
          dataBase64?: string;
        } | null;
        updates?: unknown[];
        corrections?: ReadmissionCorrectionInput[];
      };

      const rawUpdates = Array.isArray(body.updates) ? body.updates : [];
      if (rawUpdates.length === 0) {
        res.status(400).json({ ok: false, error: 'Select at least one student row to apply.' });
        return;
      }
      if (rawUpdates.length > 500) {
        res.status(400).json({ ok: false, error: 'Maximum 500 readmission updates per request.' });
        return;
      }

      try {
        // Optional uploaded order document copy (PDF / scan image / Excel / CSV) saved as BLOB in SQLite
        let archiveFileName = '';
        let archiveMimeType = '';
        let archiveBlob: Buffer | null = null;
        let archiveSha256 = '';
        let orderVerified = false;

        if (body.sourceFile && body.sourceFile.dataBase64) {
          archiveFileName = truncateStr(body.sourceFile.fileName || 'readmission-order', 160);
          archiveMimeType = inferSafeArchiveMime(String(body.sourceFile.mimeType || ''), archiveFileName);
          if (!archiveMimeType) {
            res.status(400).json({
              ok: false,
              error: 'Unsupported file format for saving order copy.',
            });
            return;
          }
          const rawB64 = String(body.sourceFile.dataBase64).trim();
          const cleanB64 =
            rawB64.includes(',') && rawB64.startsWith('data:')
              ? rawB64.slice(rawB64.indexOf(',') + 1)
              : rawB64;
          const decoded = Buffer.from(cleanB64, 'base64');
          if (decoded.length > MAX_ARCHIVE_FILE_BYTES) {
            res.status(400).json({
              ok: false,
              error: 'Order copy exceeds the 12 MB archive size limit.',
            });
            return;
          }
          if (decoded.length > 0) {
            archiveBlob = decoded;
            archiveSha256 = crypto.createHash('sha256').update(decoded).digest('hex');
          }
        }

        const savedOrderId = `ord_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const findExistingStudent = db.prepare(
          'SELECT id, reg_no, deleted, status, data_json FROM students WHERE id = ? OR reg_no = ? LIMIT 1',
        );
        let creatingNew = false;
        const sanitizedList: Record<string, unknown>[] = [];
        const seenRegKeys = new Set<string>();
        const reinstatedDiscontinued: Array<{ regNo: string; fullName: string }> = [];

        for (const item of rawUpdates) {
          const obj = (item || {}) as Record<string, unknown>;
          const rawReg = cleanRegNoDigits(String(obj.regNo || '')) || String(obj.regNo || '').trim();
          const candidateId = sanitizeId(obj.id || rawReg);
          // Prevent duplicate records within the same batch
          const dedupeKey = (rawReg || candidateId).toLowerCase();
          if (seenRegKeys.has(dedupeKey)) continue;
          seenRegKeys.add(dedupeKey);

          const existingRow = findExistingStudent.get(candidateId, rawReg) as unknown as
            | { id: string; reg_no: string; deleted: number; status: string; data_json: string }
            | undefined;

          if (!existingRow) creatingNew = true;

          // Preserve all unrelated existing student fields (personal, contact, parents, SSC/Inter/Degree, photo)
          let mergedBase: Record<string, unknown> = obj;
          if (existingRow) {
            let existingObj: Record<string, unknown> = {};
            try {
              existingObj = JSON.parse(existingRow.data_json) as Record<string, unknown>;
            } catch {
              existingObj = {};
            }
            mergedBase = {
              ...existingObj,
              course: obj.course || existingObj.course,
              batch: obj.batch || existingObj.batch,
              originalBatch: obj.originalBatch || existingObj.originalBatch || '',
              status: obj.status || existingObj.status,
              discontinuedReason: obj.discontinuedReason ?? existingObj.discontinuedReason ?? '',
              discontinuedSemester: obj.discontinuedSemester ?? existingObj.discontinuedSemester ?? 0,
              breakOfStudyAvailed:
                obj.breakOfStudyAvailed !== undefined
                  ? Boolean(obj.breakOfStudyAvailed)
                  : Boolean(existingObj.breakOfStudyAvailed),
              statusManuallyEdited: true,
              readmissionOrderNo: obj.readmissionOrderNo || existingObj.readmissionOrderNo || '',
              readmissionDate: obj.readmissionDate || existingObj.readmissionDate || '',
              readmittedAcademicYear: obj.readmittedAcademicYear || existingObj.readmittedAcademicYear || '',
              readmittedSemester: obj.readmittedSemester ?? existingObj.readmittedSemester ?? 0,
              breakOfStudyYears: obj.breakOfStudyYears ?? existingObj.breakOfStudyYears ?? '',
              readmissionRemarks: obj.readmissionRemarks ?? existingObj.readmissionRemarks ?? '',
              transferStatus: obj.transferStatus || existingObj.transferStatus || '',
              transferCollege: obj.transferCollege ?? existingObj.transferCollege ?? '',
              lastSynced: obj.lastSynced || existingObj.lastSynced || '',
            };
          }

          const resolvedId = existingRow ? existingRow.id : candidateId;
          const sanitized = sanitizeStudentRecord(
            {
              ...mergedBase,
              id: resolvedId,
              regNo: existingRow ? existingRow.reg_no : rawReg || String(obj.regNo || ''),
              readmissionOrderId: savedOrderId,
              deleted: existingRow ? existingRow.deleted === 1 : false,
            },
            actor.id,
          );
          if (existingRow && existingRow.status === 'Discontinued' && sanitized.status !== 'Discontinued') {
            reinstatedDiscontinued.push({
              regNo: String(sanitized.regNo || ''),
              fullName: String(sanitized.fullName || ''),
            });
          }
          sanitizedList.push(sanitized);
        }

        // Strict verification gate: reinstating ANY Discontinued student requires a verified original PDF/scan university order
        if (reinstatedDiscontinued.length > 0) {
          if (!archiveBlob) {
            writeAuditLog({
              actorId: actor.id,
              actorUsername: actor.username,
              actorRole: actor.role,
              action: 'READMISSION_VERIFICATION_FAILED',
              target: truncateStr(body.orderNo || 'No file uploaded', 120),
              details: `Rejected reinstatement of ${reinstatedDiscontinued.length} Discontinued student(s): original university order PDF/scan was not uploaded.`,
              ipAddress: extractClientIp(req),
            });
            res.status(400).json({
              ok: false,
              error:
                'Reinstating a Discontinued student requires uploading the original official AKNU Readmission Order (PDF or scan image). Manual entries or spreadsheets cannot clear Discontinued status.',
            });
            return;
          }

          const verification = await verifyReadmissionOrderDocument({
            buffer: archiveBlob,
            mimeType: archiveMimeType,
            fileName: archiveFileName,
            defaultAcademicYear: String(body.academicYear || ''),
          });
          archiveSha256 = verification.sha256;

          if (!verification.verified || !verification.extractedOrder) {
            writeAuditLog({
              actorId: actor.id,
              actorUsername: actor.username,
              actorRole: actor.role,
              action: 'READMISSION_VERIFICATION_FAILED',
              target: truncateStr(archiveFileName || body.orderNo || 'document', 120),
              details: truncateStr(
                verification.failureReason || 'Uploaded file failed official university readmission order verification.',
                380,
              ),
              ipAddress: extractClientIp(req),
            });
            res.status(400).json({
              ok: false,
              error:
                verification.failureReason ||
                'Uploaded file could not be verified as a legitimate, original university readmission order.',
            });
            return;
          }

          // Confirm every Discontinued student being reinstated is genuinely listed inside the uploaded official order
          const missingFromOrder = reinstatedDiscontinued.filter(
            (st) => !isStudentVerifiedInOrderEntries(st, verification.extractedOrder!.entries),
          );
          if (missingFromOrder.length > 0) {
            const names = missingFromOrder.map((m) => `${m.fullName} (${m.regNo})`).join(', ');
            writeAuditLog({
              actorId: actor.id,
              actorUsername: actor.username,
              actorRole: actor.role,
              action: 'READMISSION_VERIFICATION_FAILED',
              target: truncateStr(archiveFileName || body.orderNo || 'document', 120),
              details: truncateStr(`Discontinued student(s) not listed in uploaded university order: ${names}`, 380),
              ipAddress: extractClientIp(req),
            });
            res.status(400).json({
              ok: false,
              error: `Verification failed: Discontinued student(s) ${names} were not found in the uploaded official university readmission order.`,
            });
            return;
          }

          orderVerified = true;
        } else if (archiveBlob && (archiveMimeType === 'application/pdf' || archiveMimeType.startsWith('image/'))) {
          // Non-reinstatement order upload: still compute verification status cleanly for archive transparency
          const verification = await verifyReadmissionOrderDocument({
            buffer: archiveBlob,
            mimeType: archiveMimeType,
            fileName: archiveFileName,
            defaultAcademicYear: String(body.academicYear || ''),
          });
          archiveSha256 = verification.sha256;
          orderVerified = verification.verified;
        }

        if (
          creatingNew &&
          actor.role !== 'super_admin' &&
          !actor.permissions.canAdd &&
          !actor.permissions.canBulkUpload
        ) {
          res.status(403).json({
            ok: false,
            error: 'Access denied: Add Student or Bulk Upload permission is required to enroll new transfer-in students.',
          });
          return;
        }

        // Sanitize saved entries snapshot for viewing later
        const rawEntries = Array.isArray(body.entries) ? body.entries.slice(0, 500) : [];
        const sanitizedEntries = rawEntries.map((e) => {
          const r = (e || {}) as Record<string, unknown>;
          const dir = ['readmission_rgil', 'transfer_in_rgil', 'transfer_out_rgil', 'other_college'].includes(
            String(r.direction || ''),
          )
            ? String(r.direction)
            : 'readmission_rgil';
          const st = ['Final', 'Provisional', 'Arrears', 'Discontinued'].includes(String(r.targetStatus || ''))
            ? String(r.targetStatus)
            : 'Provisional';
          return {
            sNo: truncateStr(r.sNo, 16),
            regNo: truncateStr(r.regNo, 24),
            studentName: truncateStr(r.studentName, 120),
            course: truncateStr(r.course, 40),
            prevCourseRaw: truncateStr(r.prevCourseRaw, 60),
            prevAcademicYear: truncateStr(r.prevAcademicYear, 24),
            prevSemester:
              r.prevSemester !== null && r.prevSemester !== undefined && Number(r.prevSemester) > 0
                ? Math.min(10, Math.max(1, Number(r.prevSemester)))
                : null,
            originalBatch: truncateStr(r.originalBatch, 32),
            continuingBatch: truncateStr(r.continuingBatch, 32),
            targetAcademicYear: truncateStr(r.targetAcademicYear, 24),
            targetSemester:
              r.targetSemester !== null && r.targetSemester !== undefined && Number(r.targetSemester) > 0
                ? Math.min(10, Math.max(1, Number(r.targetSemester)))
                : null,
            breakOfStudyYears: truncateStr(r.breakOfStudyYears, 80),
            direction: dir,
            targetStatus: st,
            prevCollege: truncateStr(r.prevCollege, 160),
            targetCollege: truncateStr(r.targetCollege, 160),
            remarks: truncateStr(r.remarks, 260),
            applied: Boolean(r.applied),
          };
        });

        let updatedCount = 0;
        let addedCount = 0;
        let historyAddedCount = 0;
        let skippedDuplicateHistoryCount = 0;
        let savedCorrectionsCount = 0;
        const nowIso = new Date().toISOString();
        const orderNoSafe = truncateStr(body.orderNo || 'University Readmission Order', 140);
        const orderDateSafe = truncateStr(body.orderDate || '', 40);
        const aySafe = truncateStr(body.academicYear || '', 24);
        const subjectSafe = truncateStr(body.subject || '', 400);
        const parserSafe = truncateStr(body.parserUsed || 'local-pdf', 32);
        const appliedRegNos = sanitizedList.map((s) => String(s.regNo || ''));

        const entryByReg = new Map<string, (typeof sanitizedEntries)[number]>();
        for (const e of sanitizedEntries) {
          const k = cleanRegNoDigits(e.regNo) || e.regNo.trim().toLowerCase();
          if (k && !entryByReg.has(k)) entryByReg.set(k, e);
        }

        const checkStudentById = db.prepare('SELECT id FROM students WHERE id = ?');
        const checkDuplicateHistory = db.prepare(
          `SELECT id FROM readmission_history
           WHERE reg_no = ? AND target_academic_year = ? AND COALESCE(target_semester, 0) = ? AND direction = ?
           LIMIT 1`,
        );
        const insertHistoryStmt = db.prepare(
          `INSERT INTO readmission_history (
            id, student_id, reg_no, student_name, order_id, order_no, order_date,
            prev_course, prev_academic_year, prev_semester, prev_college,
            break_of_study_years, target_course, target_academic_year, target_semester, target_college,
            original_batch, continuing_batch, direction, transfer_status, target_status, remarks,
            applied_by_id, applied_by_username, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        runInTransaction(() => {
          for (const s of sanitizedList) {
            const exists = checkStudentById.get(String(s.id));
            if (exists) updatedCount++;
            else addedCount++;
            upsertStudentRow(s, actor.id);

            // Preserve chronological readmission history without overwriting earlier orders or creating duplicates
            const stuReg = String(s.regNo || '');
            const cleanStuReg = cleanRegNoDigits(stuReg) || stuReg.trim().toLowerCase();
            const matchedEntry = entryByReg.get(cleanStuReg);
            const targetAy = truncateStr(
              matchedEntry?.targetAcademicYear || String(s.readmittedAcademicYear || aySafe),
              24,
            );
            const targetSemNum =
              matchedEntry?.targetSemester ??
              (Number(s.readmittedSemester) > 0 ? Number(s.readmittedSemester) : null);
            const directionSafe =
              matchedEntry?.direction ||
              (s.transferStatus === 'Transferred Out'
                ? 'transfer_out_rgil'
                : s.transferStatus === 'Transferred In'
                  ? 'transfer_in_rgil'
                  : 'readmission_rgil');

            const dupHist = checkDuplicateHistory.get(
              stuReg,
              targetAy,
              targetSemNum ?? 0,
              directionSafe,
            );

            if (dupHist) {
              skippedDuplicateHistoryCount++;
            } else {
              const histId = `rhist_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
              insertHistoryStmt.run(
                histId,
                String(s.id),
                stuReg,
                truncateStr(s.fullName, 120),
                savedOrderId,
                orderNoSafe,
                orderDateSafe,
                truncateStr(matchedEntry?.prevCourseRaw || String(s.course || ''), 60),
                truncateStr(matchedEntry?.prevAcademicYear || '', 24),
                matchedEntry?.prevSemester ?? null,
                truncateStr(matchedEntry?.prevCollege || '', 160),
                truncateStr(matchedEntry?.breakOfStudyYears || String(s.breakOfStudyYears || ''), 80),
                truncateStr(matchedEntry?.course || String(s.course || ''), 60),
                targetAy,
                targetSemNum,
                truncateStr(matchedEntry?.targetCollege || String(s.transferCollege || ''), 160),
                truncateStr(String(s.originalBatch || ''), 32),
                truncateStr(String(s.batch || ''), 32),
                directionSafe,
                truncateStr(String(s.transferStatus || 'Readmitted'), 32),
                truncateStr(String(s.status || 'Provisional'), 24),
                truncateStr(matchedEntry?.remarks || String(s.readmissionRemarks || ''), 260),
                actor.id,
                actor.username,
                nowIso,
              );
              historyAddedCount++;
            }
          }

          db.prepare(
            `INSERT INTO readmission_orders (
              id, order_no, order_date, academic_year, subject, parser_used,
              source_file_name, source_mime_type, source_file_size,
              source_file_sha256, order_verified, source_file_blob,
              entries_json, applied_reg_nos_json, updated_count, added_count,
              applied_by_id, applied_by_username, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            savedOrderId,
            orderNoSafe,
            orderDateSafe,
            aySafe,
            subjectSafe,
            parserSafe,
            archiveFileName,
            archiveMimeType,
            archiveBlob ? archiveBlob.length : 0,
            archiveSha256,
            orderVerified ? 1 : 0,
            archiveBlob,
            JSON.stringify(sanitizedEntries),
            JSON.stringify(appliedRegNos),
            updatedCount,
            addedCount,
            actor.id,
            actor.username,
            nowIso,
          );

          if (Array.isArray(body.corrections) && body.corrections.length > 0) {
            savedCorrectionsCount = saveReadmissionCorrections(body.corrections, actor.username);
          }

          writeAuditLog({
            actorId: actor.id,
            actorUsername: actor.username,
            actorRole: actor.role,
            action: 'READMISSION_ORDER_APPLIED',
            target: truncateStr(orderNoSafe, 120),
            details: truncateStr(
              `Applied ${sanitizedList.length} readmission/transfer record(s) (${updatedCount} updated, ${addedCount} added, ${historyAddedCount} history entry/entries${
                skippedDuplicateHistoryCount > 0 ? `, ${skippedDuplicateHistoryCount} duplicate history skipped` : ''
              }${savedCorrectionsCount > 0 ? `, ${savedCorrectionsCount} admin correction(s) learned` : ''}${
                aySafe ? `, AY ${aySafe}` : ''
              })${orderVerified ? ' [Verified Official Order]' : ''}${archiveBlob ? ` & archived ${archiveFileName}` : ''}.`,
              380,
            ),
            ipAddress: extractClientIp(req),
          });
        });

        const savedOrder = {
          id: savedOrderId,
          orderNo: orderNoSafe,
          orderDate: orderDateSafe,
          academicYear: aySafe,
          subject: subjectSafe,
          parserUsed: parserSafe,
          sourceFileName: archiveFileName,
          sourceMimeType: archiveMimeType,
          sourceFileSize: archiveBlob ? archiveBlob.length : 0,
          sourceFileSha256: archiveSha256,
          orderVerified,
          hasFileCopy: Boolean(archiveBlob && archiveBlob.length > 0),
          entries: sanitizedEntries,
          appliedRegNos,
          updatedCount,
          addedCount,
          appliedByUsername: actor.username,
          createdAt: nowIso,
        };

        res.json({
          ok: true,
          orderId: savedOrderId,
          updatedCount,
          addedCount,
          historyAddedCount,
          skippedDuplicateHistoryCount,
          savedCorrectionsCount,
          students: sanitizedList,
          savedOrder,
        });
      } catch (err) {
        res.status(400).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Unable to apply readmission updates.',
        });
      }
    },
  );

  // Per-student chronological readmission history ledger
  app.get(
    '/api/students/:id/readmission-history',
    requireAuth,
    requirePermission('canView'),
    (req: AuthenticatedRequest, res: Response) => {
      const studentId = sanitizeId(req.params.id);
      const stu = db
        .prepare('SELECT id, reg_no FROM students WHERE id = ? OR reg_no = ? LIMIT 1')
        .get(studentId, String(req.params.id || '').trim()) as unknown as
        | { id: string; reg_no: string }
        | undefined;

      const lookupId = stu ? stu.id : studentId;
      const lookupReg = stu ? stu.reg_no : String(req.params.id || '').trim();

      const rows = db
        .prepare(
          `SELECT id, student_id, reg_no, student_name, order_id, order_no, order_date,
                  prev_course, prev_academic_year, prev_semester, prev_college,
                  break_of_study_years, target_course, target_academic_year, target_semester, target_college,
                  original_batch, continuing_batch, direction, transfer_status, target_status, remarks,
                  applied_by_username, created_at
           FROM readmission_history
           WHERE student_id = ? OR reg_no = ?
           ORDER BY created_at DESC`,
        )
        .all(lookupId, lookupReg) as unknown as Array<Record<string, unknown>>;

      const history = rows.map((r) => ({
        id: String(r.id || ''),
        studentId: String(r.student_id || ''),
        regNo: String(r.reg_no || ''),
        studentName: String(r.student_name || ''),
        orderId: String(r.order_id || ''),
        orderNo: String(r.order_no || ''),
        orderDate: String(r.order_date || ''),
        prevCourse: String(r.prev_course || ''),
        prevAcademicYear: String(r.prev_academic_year || ''),
        prevSemester: r.prev_semester !== null && r.prev_semester !== undefined ? Number(r.prev_semester) : null,
        prevCollege: String(r.prev_college || ''),
        breakOfStudyYears: String(r.break_of_study_years || ''),
        targetCourse: String(r.target_course || ''),
        targetAcademicYear: String(r.target_academic_year || ''),
        targetSemester:
          r.target_semester !== null && r.target_semester !== undefined ? Number(r.target_semester) : null,
        targetCollege: String(r.target_college || ''),
        originalBatch: String(r.original_batch || ''),
        continuingBatch: String(r.continuing_batch || ''),
        direction: String(r.direction || 'readmission_rgil'),
        transferStatus: String(r.transfer_status || 'Readmitted'),
        targetStatus: String(r.target_status || 'Provisional'),
        remarks: String(r.remarks || ''),
        appliedByUsername: String(r.applied_by_username || ''),
        createdAt: String(r.created_at || ''),
      }));

      res.json({ ok: true, history });
    },
  );

  // Continuous learning: list & delete learned readmission extraction corrections
  app.get(
    '/api/readmissions/corrections',
    requireAuth,
    requirePermission('canView'),
    (_req: AuthenticatedRequest, res: Response) => {
      res.json({ ok: true, corrections: listReadmissionCorrections(200) });
    },
  );

  app.delete(
    '/api/readmissions/corrections/:id',
    requireAuth,
    (req: AuthenticatedRequest, res: Response) => {
      const actor = req.authUser!;
      if (actor.role !== 'super_admin' && !actor.permissions.canEdit && !actor.permissions.canDelete) {
        res.status(403).json({
          ok: false,
          error: 'Access denied: Edit or Delete permission is required to manage saved corrections.',
        });
        return;
      }
      const id = sanitizeId(req.params.id);
      const removed = deleteReadmissionCorrection(id);
      if (!removed) {
        res.status(404).json({ ok: false, error: 'Saved correction memory not found.' });
        return;
      }
      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'READMISSION_CORRECTION_DELETED',
        target: id,
        details: 'Removed learned readmission extraction correction.',
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true, id });
    },
  );

  // --- Offline Examination Timetable & Result Turnaround Routes ---

  const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const ALLOWED_EXAM_COURSES = new Set(['B.A. LL.B. (5-Year)', 'LL.B. (3-Year)']);
  const ALLOWED_TIMETABLE_MIMES = new Set([
    'application/pdf',
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/webp',
    'text/csv',
    'text/plain',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ]);

  function computeExamDaysToResult(lastExamDate: string, resultDeclarationDate: string): number | null {
    if (!ISO_DATE_RE.test(lastExamDate) || !ISO_DATE_RE.test(resultDeclarationDate)) return null;
    const tLast = Date.parse(`${lastExamDate}T00:00:00Z`);
    const tRes = Date.parse(`${resultDeclarationDate}T00:00:00Z`);
    if (Number.isNaN(tLast) || Number.isNaN(tRes)) return null;
    return Math.round((tRes - tLast) / 86_400_000);
  }

  function deriveExamStatus(
    lastExamDate: string,
    resultDeclarationDate: string,
  ): 'Scheduled' | 'Completed' | 'Results Declared' {
    if (ISO_DATE_RE.test(resultDeclarationDate)) return 'Results Declared';
    if (ISO_DATE_RE.test(lastExamDate)) {
      const todayIso = new Date().toISOString().slice(0, 10);
      if (lastExamDate <= todayIso) return 'Completed';
    }
    return 'Scheduled';
  }

  function sanitizeExamPapers(raw: unknown): Array<{
    sNo: string;
    examDate: string;
    day: string;
    paperCode: string;
    subject: string;
    maxMarks: number;
  }> {
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, 40).map((item, idx) => {
      const r = (item || {}) as Record<string, unknown>;
      const examDateRaw = truncateStr(r.examDate, 20);
      return {
        sNo: truncateStr(r.sNo || String(idx + 1), 12),
        examDate: ISO_DATE_RE.test(examDateRaw) ? examDateRaw : '',
        day: truncateStr(r.day, 20),
        paperCode: truncateStr(r.paperCode, 60),
        subject: truncateStr(r.subject || `Paper ${idx + 1}`, 240),
        maxMarks: Math.max(0, Math.min(500, Number(r.maxMarks) || 75)),
      };
    });
  }

  const EXAM_SELECT_COLS = `id, title, course, batch, semester, academic_year, exam_session, exam_time,
    regulation_wef, timetable_date, first_exam_date, last_exam_date,
    result_declaration_date, days_to_result, status, papers_json,
    source_file_name, source_mime_type, source_file_size, notes,
    revision_number, revision_history_json, result_date_source,
    created_by, created_at, updated_at`;

  function serializeExamRow(row: Record<string, unknown>) {
    let papers = [];
    try {
      papers = JSON.parse(String(row.papers_json || '[]'));
    } catch {
      papers = [];
    }
    let revisionHistory: Array<Record<string, unknown>> = [];
    try {
      const parsedHist = JSON.parse(String(row.revision_history_json || '[]'));
      if (Array.isArray(parsedHist)) revisionHistory = parsedHist;
    } catch {
      revisionHistory = [];
    }
    const lastExamDate = String(row.last_exam_date || '');
    const resultDeclarationDate = String(row.result_declaration_date || '');
    const daysToResult =
      row.days_to_result !== null && row.days_to_result !== undefined
        ? Number(row.days_to_result)
        : computeExamDaysToResult(lastExamDate, resultDeclarationDate);
    const rawSource = String(row.result_date_source || '');
    const resultDateSource =
      rawSource === 'auto-detected' || rawSource === 'manual'
        ? rawSource
        : resultDeclarationDate
          ? 'manual'
          : '';
    return {
      id: String(row.id),
      title: String(row.title || ''),
      course: String(row.course || ''),
      batch: String(row.batch || ''),
      semester: Number(row.semester) || 1,
      academicYear: String(row.academic_year || ''),
      examSession: String(row.exam_session || ''),
      examTime: String(row.exam_time || ''),
      regulationWef: String(row.regulation_wef || ''),
      timetableDate: String(row.timetable_date || ''),
      firstExamDate: String(row.first_exam_date || ''),
      lastExamDate,
      resultDeclarationDate,
      resultDateSource,
      daysToResult,
      status: deriveExamStatus(lastExamDate, resultDeclarationDate),
      papers,
      sourceFileName: String(row.source_file_name || ''),
      sourceMimeType: String(row.source_mime_type || ''),
      sourceFileSize: Number(row.source_file_size) || 0,
      hasFileCopy: Number(row.source_file_size) > 0,
      notes: String(row.notes || ''),
      revisionNumber: Math.max(1, Number(row.revision_number) || 1),
      revisionHistory,
      createdBy: String(row.created_by || ''),
      createdAt: String(row.created_at || ''),
      updatedAt: String(row.updated_at || ''),
    };
  }

  registerExamNotificationRoutes({
    app,
    requireAuth,
    requirePermission,
    extractClientIp,
    verifyExamFeeApiKey,
  });

  app.get('/api/exams', requireAuth, requirePermission('canView'), (_req: AuthenticatedRequest, res: Response) => {
    const rows = db
      .prepare(
        `SELECT ${EXAM_SELECT_COLS}
         FROM exam_schedules
         ORDER BY last_exam_date DESC, created_at DESC`,
      )
      .all() as unknown as Array<Record<string, unknown>>;
    res.json({ ok: true, exams: rows.map(serializeExamRow) });
  });

  app.post('/api/exams/sync-from-results', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    if (
      actor.role !== 'super_admin' &&
      !actor.permissions.canEdit &&
      !actor.permissions.canAknuSync &&
      !actor.permissions.canBulkUpload
    ) {
      res.status(403).json({
        ok: false,
        error: 'Access denied: Edit, AKNU Sync, or Bulk Upload permission is required.',
      });
      return;
    }
    const linkedCount = syncPendingExamsFromStoredResults(actor, extractClientIp(req));
    const rows = db
      .prepare(
        `SELECT ${EXAM_SELECT_COLS}
         FROM exam_schedules
         ORDER BY last_exam_date DESC, created_at DESC`,
      )
      .all() as unknown as Array<Record<string, unknown>>;
    res.json({ ok: true, linkedCount, exams: rows.map(serializeExamRow) });
  });

  app.post(
    '/api/exams/parse-timetable',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const actor = req.authUser!;
      if (
        actor.role !== 'super_admin' &&
        !actor.permissions.canEdit &&
        !actor.permissions.canBulkUpload &&
        !actor.permissions.canAdd
      ) {
        res.status(403).json({
          ok: false,
          error: 'Access denied: Add, Edit, or Bulk Upload permission is required to parse timetables.',
        });
        return;
      }

      const body = (req.body || {}) as {
        fileName?: unknown;
        mimeType?: unknown;
        dataBase64?: unknown;
      };
      const fileName = truncateStr(body.fileName || 'timetable.pdf', 180);
      const mimeType = truncateStr(body.mimeType || 'application/pdf', 100).toLowerCase();
      const rawBase64 = String(body.dataBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
      if (!rawBase64) {
        res.status(400).json({ ok: false, error: 'Missing timetable file data.' });
        return;
      }

      const extAllowed = /\.(pdf|png|jpe?g|webp|xlsx|xls|csv|txt)$/i.test(fileName);
      if (!ALLOWED_TIMETABLE_MIMES.has(mimeType) && !extAllowed) {
        res.status(400).json({
          ok: false,
          error: 'Unsupported file format. Upload PDF, PNG/JPG image, Excel (.xlsx/.xls), CSV, or TXT.',
        });
        return;
      }

      const buffer = Buffer.from(rawBase64, 'base64');
      if (buffer.length === 0 || buffer.length > 12 * 1024 * 1024) {
        res.status(400).json({
          ok: false,
          error: 'Timetable file must be non-empty and under 12 MB.',
        });
        return;
      }

      try {
        const cohortRows = db
          .prepare(
            `SELECT course, batch, COUNT(*) AS cnt
             FROM students
             WHERE deleted = 0
             GROUP BY course, batch`,
          )
          .all() as unknown as Array<{ course: string; batch: string; cnt: number }>;
        const activeCohorts: ActiveCohortLookup[] = cohortRows.map((r) => ({
          course: String(r.course),
          batch: String(r.batch),
          count: Number(r.cnt) || 0,
        }));

        const parsed = await parseExamTimetableDocument({
          buffer,
          fileName,
          mimeType,
          activeCohorts,
        });

        const matchExistingStmt = db.prepare(
          `SELECT id, revision_number, last_exam_date
           FROM exam_schedules
           WHERE course = ? AND batch = ? AND semester = ?
           ORDER BY updated_at DESC
           LIMIT 1`,
        );

        const enrichedCandidates = parsed.candidates.map((cand) => {
          if (cand.course && cand.batch && cand.semester) {
            const match = matchExistingStmt.get(cand.course, cand.batch, Number(cand.semester)) as unknown as
              | { id: string; revision_number: number; last_exam_date: string }
              | undefined;
            if (match) {
              return {
                ...cand,
                existingExamId: String(match.id),
                existingRevisionNumber: Math.max(1, Number(match.revision_number) || 1),
                existingLastExamDate: String(match.last_exam_date || ''),
              };
            }
          }
          return cand;
        });

        res.json({ ok: true, ...parsed, candidates: enrichedCandidates });
      } catch (err) {
        res.status(400).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Unable to parse examination timetable.',
        });
      }
    },
  );

  app.post('/api/exams', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    if (
      actor.role !== 'super_admin' &&
      !actor.permissions.canAdd &&
      !actor.permissions.canEdit &&
      !actor.permissions.canBulkUpload
    ) {
      res.status(403).json({
        ok: false,
        error: 'Access denied: Add, Edit, or Bulk Upload permission is required to save examination schedules.',
      });
      return;
    }

    const body = (req.body || {}) as {
      schedules?: unknown;
      sourceFile?: { fileName?: unknown; mimeType?: unknown; dataBase64?: unknown } | null;
    };

    const rawList = Array.isArray(body.schedules) ? body.schedules : [body];
    if (rawList.length === 0 || rawList.length > 30) {
      res.status(400).json({ ok: false, error: 'Provide between 1 and 30 examination schedules to save.' });
      return;
    }

    let archiveBlob: Buffer | null = null;
    let archiveFileName = '';
    let archiveMimeType = '';
    if (body.sourceFile && typeof body.sourceFile.dataBase64 === 'string' && body.sourceFile.dataBase64.trim()) {
      const cleanedB64 = body.sourceFile.dataBase64.replace(/^data:[^;]+;base64,/, '').trim();
      const buf = Buffer.from(cleanedB64, 'base64');
      if (buf.length > 12 * 1024 * 1024) {
        res.status(400).json({ ok: false, error: 'Attached timetable file exceeds 12 MB limit.' });
        return;
      }
      if (buf.length > 0) {
        archiveBlob = buf;
        archiveFileName = truncateStr(body.sourceFile.fileName || 'timetable.pdf', 180);
        archiveMimeType = truncateStr(body.sourceFile.mimeType || 'application/pdf', 100);
      }
    }

    try {
      const nowIso = new Date().toISOString();
      const savedIds: string[] = [];
      let revisedCount = 0;
      let createdCount = 0;

      runInTransaction(() => {
        const insertStmt = db.prepare(`
          INSERT INTO exam_schedules (
            id, title, course, batch, semester, academic_year, exam_session, exam_time,
            regulation_wef, timetable_date, first_exam_date, last_exam_date,
            result_declaration_date, days_to_result, status, papers_json,
            source_file_name, source_mime_type, source_file_size, source_file_blob,
            notes, revision_number, revision_history_json, result_date_source,
            created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const findByIdStmt = db.prepare('SELECT * FROM exam_schedules WHERE id = ?');
        const findByTupleStmt = db.prepare(
          `SELECT * FROM exam_schedules
           WHERE course = ? AND batch = ? AND semester = ?
           ORDER BY updated_at DESC
           LIMIT 1`,
        );

        for (const item of rawList) {
          const r = (item || {}) as Record<string, unknown>;
          const course = truncateStr(r.course, 60);
          const batch = truncateStr(r.batch, 32);
          const semester = Number(r.semester);
          const maxSem = course === 'B.A. LL.B. (5-Year)' ? 10 : 6;

          if (!ALLOWED_EXAM_COURSES.has(course)) {
            throw new Error(`Invalid course "${course}". Select B.A. LL.B. (5-Year) or LL.B. (3-Year).`);
          }
          if (!batch || !isBatchValidForCourse(batch, course)) {
            throw new Error(`Batch "${batch}" does not match the duration of ${course}.`);
          }
          if (!Number.isInteger(semester) || semester < 1 || semester > maxSem) {
            throw new Error(`Semester must be between 1 and ${maxSem} for ${course}.`);
          }

          const papers = sanitizeExamPapers(r.papers);
          const paperDates = papers.map((p) => p.examDate).filter((d) => ISO_DATE_RE.test(d)).sort();
          const firstExamDate = ISO_DATE_RE.test(truncateStr(r.firstExamDate, 20))
            ? truncateStr(r.firstExamDate, 20)
            : paperDates[0] || '';
          const lastExamDate = ISO_DATE_RE.test(truncateStr(r.lastExamDate, 20))
            ? truncateStr(r.lastExamDate, 20)
            : paperDates[paperDates.length - 1] || '';

          if (!ISO_DATE_RE.test(lastExamDate)) {
            throw new Error(`A valid Last Examination Date (YYYY-MM-DD) is required for ${course} Sem ${semester}.`);
          }

          const incomingResultDate = truncateStr(r.resultDeclarationDate, 20);
          if (incomingResultDate && !ISO_DATE_RE.test(incomingResultDate)) {
            throw new Error('Result Declaration Date must be in YYYY-MM-DD format.');
          }

          // Check whether this should revise an existing schedule in place
          const requestedExistingId =
            typeof r.existingExamId === 'string' && SAFE_ID_REGEX.test(r.existingExamId.trim())
              ? r.existingExamId.trim()
              : '';
          const allowReplace = r.replaceExisting !== false;

          let existingRow: Record<string, unknown> | undefined;
          if (requestedExistingId) {
            existingRow = findByIdStmt.get(requestedExistingId) as unknown as Record<string, unknown> | undefined;
          } else if (allowReplace) {
            existingRow = findByTupleStmt.get(course, batch, semester) as unknown as
              | Record<string, unknown>
              | undefined;
          }

          const examSession = truncateStr(r.examSession, 60);
          const title =
            truncateStr(r.title, 180) ||
            `${course} · Sem ${semester}${examSession ? ` · ${examSession}` : ''}`;
          const timetableDate = ISO_DATE_RE.test(truncateStr(r.timetableDate, 20))
            ? truncateStr(r.timetableDate, 20)
            : '';

          if (existingRow) {
            if (actor.role !== 'super_admin' && !actor.permissions.canEdit && !actor.permissions.canBulkUpload) {
              throw new Error('Edit or Bulk Upload permission is required to revise an existing examination schedule.');
            }
            const existingId = String(existingRow.id);
            const prevRev = Math.max(1, Number(existingRow.revision_number) || 1);
            const nextRev = prevRev + 1;
            let prevHistory: Array<Record<string, unknown>> = [];
            try {
              const parsed = JSON.parse(String(existingRow.revision_history_json || '[]'));
              if (Array.isArray(parsed)) prevHistory = parsed;
            } catch {
              prevHistory = [];
            }

            const revisionNote = truncateStr(r.revisionNote, 240);
            const updatedHistory = [
              {
                revisionNumber: prevRev,
                replacedAt: nowIso,
                replacedBy: actor.username,
                previousFirstExamDate: String(existingRow.first_exam_date || ''),
                previousLastExamDate: String(existingRow.last_exam_date || ''),
                previousSourceFileName: String(existingRow.source_file_name || ''),
                note: revisionNote || 'Revised university timetable uploaded',
              },
              ...prevHistory,
            ].slice(0, 25);

            const existingResDate = String(existingRow.result_declaration_date || '');
            let effectiveResultDate = incomingResultDate;
            let effectiveResultSource = incomingResultDate ? 'manual' : '';
            if (!effectiveResultDate && existingResDate && existingResDate >= lastExamDate) {
              effectiveResultDate = existingResDate;
              effectiveResultSource = String(existingRow.result_date_source || 'manual');
            }

            const daysToResult = computeExamDaysToResult(lastExamDate, effectiveResultDate);
            if (daysToResult !== null && daysToResult < 0) {
              throw new Error('Result Declaration Date cannot be earlier than the Last Examination Date.');
            }
            const status = deriveExamStatus(lastExamDate, effectiveResultDate);

            const nextFileName = archiveFileName || truncateStr(r.sourceFileName, 180) || String(existingRow.source_file_name || '');
            const nextMimeType = archiveMimeType || truncateStr(r.sourceMimeType, 100) || String(existingRow.source_mime_type || '');
            const nextNotes = truncateStr(r.notes, 400) || String(existingRow.notes || '');

            if (archiveBlob) {
              db.prepare(
                `UPDATE exam_schedules
                 SET title = ?, course = ?, batch = ?, semester = ?, academic_year = ?,
                     exam_session = ?, exam_time = ?, regulation_wef = ?, timetable_date = ?,
                     first_exam_date = ?, last_exam_date = ?, result_declaration_date = ?,
                     days_to_result = ?, status = ?, papers_json = ?,
                     source_file_name = ?, source_mime_type = ?, source_file_size = ?, source_file_blob = ?,
                     notes = ?, revision_number = ?, revision_history_json = ?, result_date_source = ?,
                     updated_at = ?
                 WHERE id = ?`,
              ).run(
                title,
                course,
                batch,
                semester,
                truncateStr(r.academicYear, 24) || String(existingRow.academic_year || ''),
                examSession || String(existingRow.exam_session || ''),
                truncateStr(r.examTime, 60) || String(existingRow.exam_time || ''),
                truncateStr(r.regulationWef, 80) || String(existingRow.regulation_wef || ''),
                timetableDate || String(existingRow.timetable_date || ''),
                firstExamDate,
                lastExamDate,
                effectiveResultDate,
                daysToResult,
                status,
                JSON.stringify(papers),
                nextFileName,
                nextMimeType,
                archiveBlob.length,
                archiveBlob,
                nextNotes,
                nextRev,
                JSON.stringify(updatedHistory),
                effectiveResultSource,
                nowIso,
                existingId,
              );
            } else {
              db.prepare(
                `UPDATE exam_schedules
                 SET title = ?, course = ?, batch = ?, semester = ?, academic_year = ?,
                     exam_session = ?, exam_time = ?, regulation_wef = ?, timetable_date = ?,
                     first_exam_date = ?, last_exam_date = ?, result_declaration_date = ?,
                     days_to_result = ?, status = ?, papers_json = ?,
                     notes = ?, revision_number = ?, revision_history_json = ?, result_date_source = ?,
                     updated_at = ?
                 WHERE id = ?`,
              ).run(
                title,
                course,
                batch,
                semester,
                truncateStr(r.academicYear, 24) || String(existingRow.academic_year || ''),
                examSession || String(existingRow.exam_session || ''),
                truncateStr(r.examTime, 60) || String(existingRow.exam_time || ''),
                truncateStr(r.regulationWef, 80) || String(existingRow.regulation_wef || ''),
                timetableDate || String(existingRow.timetable_date || ''),
                firstExamDate,
                lastExamDate,
                effectiveResultDate,
                daysToResult,
                status,
                JSON.stringify(papers),
                nextNotes,
                nextRev,
                JSON.stringify(updatedHistory),
                effectiveResultSource,
                nowIso,
                existingId,
              );
            }

            savedIds.push(existingId);
            revisedCount++;
            writeAuditLog({
              actorId: actor.id,
              actorUsername: actor.username,
              actorRole: actor.role,
              action: 'EXAM_SCHEDULE_REVISED',
              target: `${batch} Sem ${semester} (Rev ${nextRev})`,
              details: `Updated timetable in place from last exam ${String(existingRow.last_exam_date || '—')} to ${lastExamDate}${
                archiveFileName ? ` (${archiveFileName})` : ''
              }.`,
              ipAddress: extractClientIp(req),
            });
          } else {
            const daysToResult = computeExamDaysToResult(lastExamDate, incomingResultDate);
            if (daysToResult !== null && daysToResult < 0) {
              throw new Error('Result Declaration Date cannot be earlier than the Last Examination Date.');
            }
            const status = deriveExamStatus(lastExamDate, incomingResultDate);
            const id = `exam_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
            const fileName = archiveFileName || truncateStr(r.sourceFileName, 180);
            const mimeType = archiveMimeType || truncateStr(r.sourceMimeType, 100);
            const fileSize = archiveBlob ? archiveBlob.length : 0;

            insertStmt.run(
              id,
              title,
              course,
              batch,
              semester,
              truncateStr(r.academicYear, 24),
              examSession,
              truncateStr(r.examTime, 60),
              truncateStr(r.regulationWef, 80),
              timetableDate,
              firstExamDate,
              lastExamDate,
              incomingResultDate,
              daysToResult,
              status,
              JSON.stringify(papers),
              fileName,
              mimeType,
              fileSize,
              archiveBlob,
              truncateStr(r.notes, 400),
              1,
              '[]',
              incomingResultDate ? 'manual' : '',
              actor.username,
              nowIso,
              nowIso,
            );
            savedIds.push(id);
            createdCount++;
          }
        }

        // Auto-recognize if results for any saved timetable are already stored in the database
        syncPendingExamsFromStoredResults(actor, extractClientIp(req), savedIds);

        if (createdCount > 0) {
          writeAuditLog({
            actorId: actor.id,
            actorUsername: actor.username,
            actorRole: actor.role,
            action: 'EXAM_SCHEDULE_SAVED',
            target: `${createdCount} new${revisedCount > 0 ? `, ${revisedCount} revised` : ''}`,
            details: `Saved ${createdCount} new and ${revisedCount} revised examination schedule(s)${
              archiveFileName ? ` from ${archiveFileName}` : ''
            }.`,
            ipAddress: extractClientIp(req),
          });
        }
      });

      const selectSavedStmt = db.prepare(`SELECT ${EXAM_SELECT_COLS} FROM exam_schedules WHERE id = ?`);
      const savedRows = savedIds
        .map((id) => selectSavedStmt.get(id) as unknown as Record<string, unknown> | undefined)
        .filter((r): r is Record<string, unknown> => Boolean(r))
        .map(serializeExamRow);

      res.json({ ok: true, exams: savedRows, createdCount, revisedCount });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to save examination schedule.',
      });
    }
  });

  app.put('/api/exams/:id', requireAuth, requirePermission('canEdit'), (req: AuthenticatedRequest, res: Response) => {
    const id = String(req.params.id || '').trim();
    if (!SAFE_ID_REGEX.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid exam schedule ID.' });
      return;
    }

    const existing = db
      .prepare('SELECT * FROM exam_schedules WHERE id = ?')
      .get(id) as unknown as Record<string, unknown> | undefined;
    if (!existing) {
      res.status(404).json({ ok: false, error: 'Examination schedule not found.' });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const course = body.course !== undefined ? truncateStr(body.course, 60) : String(existing.course);
    const batch = body.batch !== undefined ? truncateStr(body.batch, 32) : String(existing.batch);
    const semester = body.semester !== undefined ? Number(body.semester) : Number(existing.semester);
    const maxSem = course === 'B.A. LL.B. (5-Year)' ? 10 : 6;

    if (!ALLOWED_EXAM_COURSES.has(course)) {
      res.status(400).json({ ok: false, error: 'Invalid course selection.' });
      return;
    }
    if (!batch || !isBatchValidForCourse(batch, course)) {
      res.status(400).json({ ok: false, error: `Batch "${batch}" does not match ${course}.` });
      return;
    }
    if (!Number.isInteger(semester) || semester < 1 || semester > maxSem) {
      res.status(400).json({ ok: false, error: `Semester must be 1–${maxSem} for ${course}.` });
      return;
    }

    const papers =
      body.papers !== undefined
        ? sanitizeExamPapers(body.papers)
        : (JSON.parse(String(existing.papers_json || '[]')) as ReturnType<typeof sanitizeExamPapers>);

    const firstExamDate =
      body.firstExamDate !== undefined
        ? truncateStr(body.firstExamDate, 20)
        : String(existing.first_exam_date || '');
    const lastExamDate =
      body.lastExamDate !== undefined
        ? truncateStr(body.lastExamDate, 20)
        : String(existing.last_exam_date || '');
    if (!ISO_DATE_RE.test(lastExamDate)) {
      res.status(400).json({ ok: false, error: 'Valid Last Examination Date (YYYY-MM-DD) is required.' });
      return;
    }

    const resultDeclarationDate =
      body.resultDeclarationDate !== undefined
        ? truncateStr(body.resultDeclarationDate, 20)
        : String(existing.result_declaration_date || '');
    if (resultDeclarationDate && !ISO_DATE_RE.test(resultDeclarationDate)) {
      res.status(400).json({ ok: false, error: 'Result Declaration Date must be in YYYY-MM-DD format.' });
      return;
    }

    const daysToResult = computeExamDaysToResult(lastExamDate, resultDeclarationDate);
    if (daysToResult !== null && daysToResult < 0) {
      res.status(400).json({
        ok: false,
        error: 'Result Declaration Date cannot be earlier than the Last Examination Date.',
      });
      return;
    }

    const resultDateSource =
      body.resultDeclarationDate !== undefined
        ? resultDeclarationDate
          ? 'manual'
          : ''
        : String(existing.result_date_source || (resultDeclarationDate ? 'manual' : ''));

    const status = deriveExamStatus(lastExamDate, resultDeclarationDate);
    const title = body.title !== undefined ? truncateStr(body.title, 180) : String(existing.title || '');
    const academicYear =
      body.academicYear !== undefined ? truncateStr(body.academicYear, 24) : String(existing.academic_year || '');
    const examSession =
      body.examSession !== undefined ? truncateStr(body.examSession, 60) : String(existing.exam_session || '');
    const examTime =
      body.examTime !== undefined ? truncateStr(body.examTime, 60) : String(existing.exam_time || '');
    const regulationWef =
      body.regulationWef !== undefined ? truncateStr(body.regulationWef, 80) : String(existing.regulation_wef || '');
    const notes = body.notes !== undefined ? truncateStr(body.notes, 400) : String(existing.notes || '');
    const nowIso = new Date().toISOString();

    db.prepare(
      `UPDATE exam_schedules
       SET title = ?, course = ?, batch = ?, semester = ?, academic_year = ?,
           exam_session = ?, exam_time = ?, regulation_wef = ?, first_exam_date = ?,
           last_exam_date = ?, result_declaration_date = ?, days_to_result = ?,
           status = ?, papers_json = ?, notes = ?, result_date_source = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      title,
      course,
      batch,
      semester,
      academicYear,
      examSession,
      examTime,
      regulationWef,
      ISO_DATE_RE.test(firstExamDate) ? firstExamDate : '',
      lastExamDate,
      resultDeclarationDate,
      daysToResult,
      status,
      JSON.stringify(papers),
      notes,
      resultDateSource,
      nowIso,
      id,
    );

    const actor = req.authUser!;
    writeAuditLog({
      actorId: actor.id,
      actorUsername: actor.username,
      actorRole: actor.role,
      action: 'EXAM_SCHEDULE_UPDATED',
      target: `${batch} Sem ${semester}`,
      details: resultDeclarationDate
        ? `Result declaration date set to ${resultDeclarationDate} (${daysToResult} days after last exam ${lastExamDate}).`
        : `Updated examination schedule (${lastExamDate}).`,
      ipAddress: extractClientIp(req),
    });

    const updated = db
      .prepare(`SELECT ${EXAM_SELECT_COLS} FROM exam_schedules WHERE id = ?`)
      .get(id) as unknown as Record<string, unknown>;

    res.json({ ok: true, exam: serializeExamRow(updated) });
  });

  app.delete('/api/exams/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    if (actor.role !== 'super_admin' && !actor.permissions.canDelete && !actor.permissions.canEdit) {
      res.status(403).json({
        ok: false,
        error: 'Access denied: Edit or Delete permission is required to remove examination schedules.',
      });
      return;
    }
    const id = String(req.params.id || '').trim();
    if (!SAFE_ID_REGEX.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid exam schedule ID.' });
      return;
    }

    const existing = db
      .prepare('SELECT id, title, batch, semester FROM exam_schedules WHERE id = ?')
      .get(id) as unknown as { id: string; title: string; batch: string; semester: number } | undefined;
    if (!existing) {
      res.status(404).json({ ok: false, error: 'Examination schedule not found.' });
      return;
    }

    db.prepare('DELETE FROM exam_schedules WHERE id = ?').run(id);
    writeAuditLog({
      actorId: actor.id,
      actorUsername: actor.username,
      actorRole: actor.role,
      action: 'EXAM_SCHEDULE_DELETED',
      target: `${existing.batch} Sem ${existing.semester}`,
      details: `Removed examination schedule "${existing.title}".`,
      ipAddress: extractClientIp(req),
    });

    res.json({ ok: true });
  });

  app.get('/api/exams/:id/file', requireAuth, requirePermission('canView'), (req: AuthenticatedRequest, res: Response) => {
    const id = String(req.params.id || '').trim();
    if (!SAFE_ID_REGEX.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid exam schedule ID.' });
      return;
    }
    const row = db
      .prepare(
        'SELECT source_file_name, source_mime_type, source_file_blob FROM exam_schedules WHERE id = ?',
      )
      .get(id) as unknown as
      | { source_file_name: string; source_mime_type: string; source_file_blob: Uint8Array | null }
      | undefined;

    if (!row || !row.source_file_blob) {
      res.status(404).json({ ok: false, error: 'Original timetable file copy not found.' });
      return;
    }

    const safeFileName = String(row.source_file_name || 'timetable.pdf')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 120);
    const mime = ALLOWED_TIMETABLE_MIMES.has(String(row.source_mime_type || '').toLowerCase())
      ? String(row.source_mime_type)
      : 'application/octet-stream';

    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `inline; filename="${safeFileName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(Buffer.from(row.source_file_blob));
  });

  // --- Live AKNU Portal Proxy Routes ---

  app.get('/api/aknu/lookup', requireAuth, requirePermission('canView'), async (req: AuthenticatedRequest, res: Response) => {
    const reg = String(req.query.reg || '').trim();
    const includeAll = req.query.all === '1' || req.query.all === 'true';
    if (!NUMERIC_REG.test(reg)) {
      res.status(400).json({ ok: false, error: 'Enter a valid registration number (8–14 digits).' });
      return;
    }
    try {
      const data = await lookupAknuRaw(reg, includeAll);
      res.json({ ok: true, ...data });
    } catch (err) {
      res.status(502).json({
        ok: false,
        error: `Could not reach the AKNU API: ${err instanceof Error ? err.message : 'Unknown error'}`,
      });
    }
  });

  app.post('/api/aknu/fetch', requireAuth, requirePermission('canAknuSync'), async (req: AuthenticatedRequest, res: Response) => {
    const regRaw = String(req.query.regNo || (req.body as { regNo?: string })?.regNo || '').trim();
    if (!NUMERIC_REG.test(regRaw)) {
      res.status(400).json({
        ok: false,
        error: `AKNU portal requires an 8–14 digit register number; received "${regRaw}".`,
      });
      return;
    }
    try {
      const result = await fetchStudentFromAknu(regRaw);
      res.json({ ok: true, regNo: regRaw, ...result });
    } catch (err) {
      res.status(502).json({
        ok: false,
        error: `Could not fetch from AKNU: ${err instanceof Error ? err.message : 'Unknown error'}`,
      });
    }
  });

  app.post('/api/aknu/sync', requireAuth, requirePermission('canAknuSync'), (req: AuthenticatedRequest, res: Response) => {
    if (activeJob && activeJob.running) {
      res.status(409).json({ ok: false, error: 'An AKNU fetch job is already running.' });
      return;
    }
    const body = (req.body || {}) as { regNos?: unknown };
    const rawList = Array.isArray(body.regNos) ? body.regNos : [];
    const regs = Array.from(
      new Set(
        rawList
          .map((v) => String(v ?? '').trim())
          .filter((r) => NUMERIC_REG.test(r)),
      ),
    ).slice(0, 500);

    if (regs.length === 0) {
      res.status(400).json({
        ok: false,
        error: 'No 8–14 digit AKNU register numbers found in the current filter.',
      });
      return;
    }

    const job: SyncJob = {
      id: `sync-${Date.now()}`,
      ownerUid: req.authUser?.id || '',
      running: true,
      cancel: false,
      total: regs.length,
      done: 0,
      ok: 0,
      failed: 0,
      empty: 0,
      partial: 0,
      current: '',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      errors: [],
      resultsByReg: {},
    };
    activeJob = job;
    void runSyncJob(job, regs);
    res.json({ ok: true, job: serializeJob(job) });
  });

  app.get('/api/aknu/status', requireAuth, requirePermission('canAknuSync'), (req: AuthenticatedRequest, res: Response) => {
    if (activeJob && activeJob.ownerUid !== req.authUser?.id && req.authUser?.role !== 'super_admin') {
      res.json({ ok: true, job: null, apiBase: API_BASE });
      return;
    }
    res.json({ ok: true, job: serializeJob(activeJob), apiBase: API_BASE });
  });

  app.post('/api/aknu/cancel', requireAuth, requirePermission('canAknuSync'), (req: AuthenticatedRequest, res: Response) => {
    if (
      activeJob &&
      activeJob.running &&
      (activeJob.ownerUid === req.authUser?.id || req.authUser?.role === 'super_admin')
    ) {
      activeJob.cancel = true;
    }
    res.json({ ok: true, job: serializeJob(activeJob) });
  });

  // --- 100% Offline Local LLM (Ollama) Routes ---

  function loadActiveStudentsForLlm(): Array<Record<string, unknown>> {
    const rows = db
      .prepare('SELECT data_json FROM students WHERE deleted = 0')
      .all() as unknown as Array<{ data_json: string }>;
    const out: Array<Record<string, unknown>> = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(String(r.data_json || '{}')) as Record<string, unknown>;
        if (!parsed.deleted) out.push(parsed);
      } catch {
        // skip corrupt row
      }
    }
    return out;
  }

  function buildAggregateSnapshotForLlm(
    cohortCourse: string,
    cohortBatch: string,
  ): AggregateSnapshot {
    const allStudents = loadActiveStudentsForLlm();
    const scoped = allStudents.filter((s) => {
      if (cohortCourse && cohortCourse !== 'ALL' && String(s.course || '') !== cohortCourse) return false;
      if (cohortBatch && cohortBatch !== 'ALL' && String(s.batch || '') !== cohortBatch) return false;
      return true;
    });

    const totalStudents = scoped.length;
    const discontinuedStudents = scoped.filter((s) => String(s.status || '') === 'Discontinued').length;
    const activeStudents = totalStudents - discontinuedStudents;
    const femaleCount = scoped.filter((s) => String(s.gender || '').toLowerCase() === 'female').length;
    const maleCount = scoped.filter((s) => String(s.gender || '').toLowerCase() === 'male').length;
    const scholarshipYesCount = scoped.filter((s) => String(s.scholarship || '').toLowerCase() === 'yes').length;

    const evaluated = scoped.filter((s) => Number(s.cgpa) > 0);
    const avgCgpa =
      evaluated.length > 0
        ? evaluated.reduce((sum, s) => sum + Number(s.cgpa || 0), 0) / evaluated.length
        : 0;

    const allClearCount = scoped.filter(
      (s) => String(s.status || '') !== 'Discontinued' && Number(s.arrearsCount || 0) === 0,
    ).length;
    const withArrearsCount = scoped.filter(
      (s) => String(s.status || '') !== 'Discontinued' && Number(s.arrearsCount || 0) > 0,
    ).length;

    const distinctionCount = scoped.filter((s) => String(s.studentClass || '') === 'Distinction').length;
    const firstClassCount = scoped.filter((s) => String(s.studentClass || '') === 'First Class').length;
    const secondClassCount = scoped.filter((s) => String(s.studentClass || '') === 'Second Class').length;
    const passClassCount = scoped.filter((s) => String(s.studentClass || '') === 'Pass').length;

    // Paper pass rate within scope
    const scopedIds = new Set(scoped.map((s) => String(s.id || '')));
    const scopedRegs = new Set(scoped.map((s) => String(s.regNo || '')));
    const resultRows = db
      .prepare('SELECT student_id, reg_no, status FROM results')
      .all() as unknown as Array<{ student_id: string; reg_no: string; status: string }>;
    let totalPapers = 0;
    let passedPapers = 0;
    for (const rr of resultRows) {
      if (
        (cohortCourse && cohortCourse !== 'ALL') ||
        (cohortBatch && cohortBatch !== 'ALL')
      ) {
        if (!scopedIds.has(String(rr.student_id)) && !scopedRegs.has(String(rr.reg_no))) continue;
      }
      totalPapers++;
      if (String(rr.status) === 'Pass') passedPapers++;
    }
    const paperPassPct = totalPapers > 0 ? (passedPapers / totalPapers) * 100 : 0;

    // Exam turnaround stats
    const examRows = db
      .prepare('SELECT course, batch, status, days_to_result FROM exam_schedules')
      .all() as unknown as Array<{
        course: string;
        batch: string;
        status: string;
        days_to_result: number | null;
      }>;
    const scopedExams = examRows.filter((e) => {
      if (cohortCourse && cohortCourse !== 'ALL' && e.course !== cohortCourse) return false;
      if (cohortBatch && cohortBatch !== 'ALL' && e.batch !== cohortBatch) return false;
      return true;
    });
    const declaredExams = scopedExams.filter(
      (e) => e.days_to_result !== null && e.days_to_result !== undefined,
    );
    const avgExamTurnaroundDays =
      declaredExams.length > 0
        ? Math.round(
            declaredExams.reduce((sum, e) => sum + Number(e.days_to_result || 0), 0) /
              declaredExams.length,
          )
        : null;
    const pendingExamResultsCount = scopedExams.filter((e) => e.status === 'Completed').length;

    // Course breakdown
    const byCourse = new Map<string, { count: number; cgpaSum: number; cgpaN: number; arrears: number }>();
    const byBatch = new Map<string, { course: string; batch: string; count: number; cgpaSum: number; cgpaN: number }>();
    for (const s of scoped) {
      const c = String(s.course || 'Unknown');
      const b = String(s.batch || 'Unknown');
      const curC = byCourse.get(c) || { count: 0, cgpaSum: 0, cgpaN: 0, arrears: 0 };
      curC.count++;
      if (Number(s.cgpa) > 0) {
        curC.cgpaSum += Number(s.cgpa);
        curC.cgpaN++;
      }
      if (Number(s.arrearsCount || 0) > 0) curC.arrears++;
      byCourse.set(c, curC);

      const bk = `${c}|${b}`;
      const curB = byBatch.get(bk) || { course: c, batch: b, count: 0, cgpaSum: 0, cgpaN: 0 };
      curB.count++;
      if (Number(s.cgpa) > 0) {
        curB.cgpaSum += Number(s.cgpa);
        curB.cgpaN++;
      }
      byBatch.set(bk, curB);
    }

    const scopeLabel =
      cohortCourse && cohortCourse !== 'ALL'
        ? `${cohortCourse}${cohortBatch && cohortBatch !== 'ALL' ? ` · Batch ${cohortBatch}` : ' · All Batches'}`
        : cohortBatch && cohortBatch !== 'ALL'
          ? `All Courses · Batch ${cohortBatch}`
          : 'All Courses & Batches (Institution-Wide)';

    return {
      scopeLabel,
      totalStudents,
      activeStudents,
      discontinuedStudents,
      femaleCount,
      maleCount,
      scholarshipYesCount,
      allClearCount,
      withArrearsCount,
      avgCgpa,
      distinctionCount,
      firstClassCount,
      secondClassCount,
      passClassCount,
      totalPapers,
      paperPassPct,
      avgExamTurnaroundDays,
      pendingExamResultsCount,
      courseBreakdown: Array.from(byCourse.entries()).map(([course, d]) => ({
        course,
        count: d.count,
        avgCgpa: d.cgpaN > 0 ? d.cgpaSum / d.cgpaN : 0,
        arrears: d.arrears,
      })),
      batchBreakdown: Array.from(byBatch.values()).map((d) => ({
        course: d.course,
        batch: d.batch,
        count: d.count,
        avgCgpa: d.cgpaN > 0 ? d.cgpaSum / d.cgpaN : 0,
      })),
    };
  }

  app.get('/api/local-llm/status', requireAuth, requirePermission('canView'), async (req: AuthenticatedRequest, res: Response) => {
    await ensureSystemRagKnowledgeSeeded();
    const forceRefresh = String(req.query.refresh || '') === '1';
    const status = await checkLocalLlmStatus(forceRefresh);
    const { profile } = getCachedFullDatabaseProfile(forceRefresh);
    const schema = discoverDatabaseSchema(forceRefresh);
    res.json({
      ok: true,
      ...status,
      dbProfile: profile,
      schemaSummary: schema,
      ragDocumentCount: schema.liveCounts.ragDocuments,
      ragChunkCount: schema.liveCounts.ragChunks,
      webKnowledgeCount: countWebKnowledge(),
    });
  });

  app.get('/api/local-llm/schema', requireAuth, requirePermission('canView'), async (req: AuthenticatedRequest, res: Response) => {
    await ensureSystemRagKnowledgeSeeded();
    const forceRefresh = String(req.query.refresh || '') === '1';
    const schema = discoverDatabaseSchema(forceRefresh);
    res.json({ ok: true, schema });
  });

  /* ── Local RAG Knowledge Base (Offline Circulars, Regulations, Documents) ── */

  app.get('/api/local-llm/rag/documents', requireAuth, requirePermission('canView'), async (_req: AuthenticatedRequest, res: Response) => {
    await ensureSystemRagKnowledgeSeeded();
    res.json({ ok: true, documents: listRagDocuments(120) });
  });

  app.post(
    '/api/local-llm/rag/documents',
    express.json({ limit: '20mb' }),
    requireAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const actor = req.authUser!;
      if (actor.role !== 'super_admin' && !actor.permissions.canEdit && !actor.permissions.canBulkUpload) {
        res.status(403).json({
          ok: false,
          error: 'Edit, Bulk Upload, or Super Admin permission is required to index local RAG documents.',
        });
        return;
      }

      const body = (req.body || {}) as {
        title?: unknown;
        docType?: unknown;
        sourceName?: unknown;
        contentText?: unknown;
        fileName?: unknown;
        mimeType?: unknown;
        dataBase64?: unknown;
      };

      const docType = truncateStr(body.docType || 'circular', 60);
      const sourceName = truncateStr(body.sourceName || 'RGIL Administrative Upload', 120);
      let title = truncateStr(body.title, 200);
      let fileName = truncateStr(body.fileName, 160);
      let contentText = typeof body.contentText === 'string' ? body.contentText.trim() : '';

      try {
        if (!contentText && typeof body.dataBase64 === 'string' && body.dataBase64.trim()) {
          const extracted = await extractUploadedDocument({
            fileName: fileName || 'uploaded_document',
            mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
            dataBase64: body.dataBase64,
          });
          contentText = extracted.fullText;
          fileName = extracted.fileName;
          if (!title) {
            title = extracted.headings[0] || extracted.fileName.replace(/\.[^.]+$/, '');
          }
        }

        if (!title || contentText.length < 15) {
          res.status(400).json({
            ok: false,
            error: 'Provide a document title and readable text (or upload a PDF, spreadsheet, image, or text file).',
          });
          return;
        }

        const doc = await indexRagDocument({
          title,
          docType,
          sourceName,
          fileName,
          contentText,
          isSystem: false,
          indexedBy: actor.username,
        });
        invalidateDiscoveredSchemaCache();

        writeAuditLog({
          actorId: actor.id,
          actorUsername: actor.username,
          actorRole: actor.role,
          action: 'AI_RAG_DOCUMENT_INDEXED',
          target: doc.id,
          details: `Indexed local RAG document "${doc.title}" (${doc.docType}, ${doc.chunkCount} chunks).`,
          ipAddress: extractClientIp(req),
        });

        res.json({ ok: true, document: doc });
      } catch (err) {
        res.status(400).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Unable to index document into local knowledge base.',
        });
      }
    },
  );

  app.delete('/api/local-llm/rag/documents/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    if (actor.role !== 'super_admin' && !actor.permissions.canEdit && !actor.permissions.canDelete) {
      res.status(403).json({
        ok: false,
        error: 'Edit, Delete, or Super Admin permission is required to remove RAG documents.',
      });
      return;
    }
    const id = truncateStr(req.params.id, 64);
    if (!SAFE_ID_REGEX.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid document ID.' });
      return;
    }
    const removed = deleteRagDocument(id);
    if (!removed) {
      res.status(404).json({
        ok: false,
        error: 'Document not found or is a built-in institutional regulation that cannot be deleted.',
      });
      return;
    }
    invalidateDiscoveredSchemaCache();
    writeAuditLog({
      actorId: actor.id,
      actorUsername: actor.username,
      actorRole: actor.role,
      action: 'AI_RAG_DOCUMENT_DELETED',
      target: id,
      details: `Removed local RAG knowledge document ${id}.`,
      ipAddress: extractClientIp(req),
    });
    res.json({ ok: true, id });
  });

  /* ── Persistent Multi-Turn Conversations & Verified Admin Feedback ── */

  app.get('/api/local-llm/conversations', requireAuth, requirePermission('canView'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    res.json({ ok: true, conversations: listUserConversations(actor.id, 40) });
  });

  app.post('/api/local-llm/conversations', requireAuth, requirePermission('canView'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const title = truncateStr((req.body as { title?: unknown })?.title, 110);
    const conv = createConversation(actor.id, title || 'New Conversation');
    res.json({ ok: true, conversation: conv });
  });

  app.get('/api/local-llm/conversations/:id', requireAuth, requirePermission('canView'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const id = truncateStr(req.params.id, 64);
    if (!SAFE_ID_REGEX.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid conversation ID.' });
      return;
    }
    const conv = getOwnedConversation(id, actor.id);
    if (!conv) {
      res.status(404).json({ ok: false, error: 'Conversation not found.' });
      return;
    }
    res.json({ ok: true, conversation: conv, messages: getConversationMessages(conv.id, 80) });
  });

  app.delete('/api/local-llm/conversations/:id', requireAuth, requirePermission('canView'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const id = truncateStr(req.params.id, 64);
    if (!SAFE_ID_REGEX.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid conversation ID.' });
      return;
    }
    const deleted = deleteOwnedConversation(id, actor.id);
    if (!deleted) {
      res.status(404).json({ ok: false, error: 'Conversation not found.' });
      return;
    }
    res.json({ ok: true, id });
  });

  app.post('/api/local-llm/messages/:id/feedback', requireAuth, requirePermission('canView'), (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    const id = truncateStr(req.params.id, 64);
    if (!SAFE_ID_REGEX.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid message ID.' });
      return;
    }
    const body = (req.body || {}) as { rating?: unknown; note?: unknown; approveAsMemory?: unknown };
    const ratingNum = Number(body.rating);
    const rating: -1 | 0 | 1 = ratingNum > 0 ? 1 : ratingNum < 0 ? -1 : 0;
    const note = truncateStr(body.note, 300);

    const updated = recordMessageFeedback({
      messageId: id,
      userId: actor.id,
      rating,
      note,
    });
    if (!updated.ok) {
      res.status(404).json({ ok: false, error: 'Message not found.' });
      return;
    }

    // ONLY promote to trusted learning memory if an authorized admin explicitly approves (+1)
    let savedMemory = null;
    if (
      body.approveAsMemory === true &&
      rating === 1 &&
      (actor.role === 'super_admin' || actor.permissions.canEdit) &&
      updated.userPrompt &&
      updated.appliedFilters &&
      Object.keys(updated.appliedFilters).length > 0
    ) {
      try {
        const dataset = loadAndAnalyzeFullDatabase();
        const cleanFilters = sanitizeUniversalFilter(updated.appliedFilters, dataset.profile);
        savedMemory = saveAiLearningMemory({
          kind: 'query_example',
          questionPattern: updated.userPrompt,
          filters: cleanFilters,
          ruleNote: note || `Verified by ${actor.username}`,
          actorUsername: actor.username,
        });
      } catch {
        savedMemory = null;
      }
    }

    writeAuditLog({
      actorId: actor.id,
      actorUsername: actor.username,
      actorRole: actor.role,
      action: 'AI_RESPONSE_FEEDBACK',
      target: id,
      details: `Recorded AI feedback (${rating > 0 ? 'verified' : rating < 0 ? 'flagged' : 'cleared'})${savedMemory ? ' and saved verified query rule.' : '.'}`,
      ipAddress: extractClientIp(req),
    });

    res.json({ ok: true, rating, savedMemory });
  });

  /* ── Intelligent Multi-Tool Offline AI Chat Endpoint ── */

  app.post(
    '/api/local-llm/chat',
    express.json({ limit: '20mb' }),
    requireAuth,
    requirePermission('canView'),
    async (req: AuthenticatedRequest, res: Response) => {
      const actor = req.authUser!;
      const body = (req.body || {}) as {
        conversationId?: unknown;
        prompt?: unknown;
        attachment?: { fileName?: unknown; mimeType?: unknown; dataBase64?: unknown } | null;
        overrideFilters?: unknown;
      };

      const conversationId =
        typeof body.conversationId === 'string' && SAFE_ID_REGEX.test(body.conversationId.trim())
          ? body.conversationId.trim()
          : undefined;
      const prompt = truncateStr(body.prompt, 1200);

      let attachment: UploadedAttachmentInput | null = null;
      if (body.attachment && typeof body.attachment === 'object' && typeof body.attachment.dataBase64 === 'string' && body.attachment.dataBase64.trim()) {
        attachment = {
          fileName: truncateStr(body.attachment.fileName || 'uploaded_document', 160),
          mimeType: typeof body.attachment.mimeType === 'string' ? body.attachment.mimeType.slice(0, 120) : undefined,
          dataBase64: body.attachment.dataBase64,
        };
      }

      const overrideFilters =
        body.overrideFilters && typeof body.overrideFilters === 'object' && !Array.isArray(body.overrideFilters)
          ? (body.overrideFilters as Record<string, unknown>)
          : null;

      if (!prompt && !attachment && !overrideFilters) {
        res.status(400).json({
          ok: false,
          error: 'Enter a question or attach a PDF/spreadsheet document to analyze.',
        });
        return;
      }

      try {
        const result = await runIntelligentAiChat({
          userId: actor.id,
          conversationId,
          prompt,
          attachment,
          overrideFilters,
          buildSnapshot: (course, batch) => buildAggregateSnapshotForLlm(course, batch),
        });

        writeAuditLog({
          actorId: actor.id,
          actorUsername: actor.username,
          actorRole: actor.role,
          action: attachment ? 'AI_DOCUMENT_ANALYZED' : 'AI_ASSISTANT_QUERY',
          target: result.intent,
          details: `Tools: [${result.toolsUsed.join(', ')}] · Engine: ${result.engine} (${result.model}) · ${result.durationMs}ms`,
          ipAddress: extractClientIp(req),
        });

        res.json({
          ok: true,
          ...result,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Local AI assistant failed to process the request.',
        });
      }
    },
  );

  app.get('/api/local-llm/profile', requireAuth, requirePermission('canView'), (_req: AuthenticatedRequest, res: Response) => {
    const dataset = loadAndAnalyzeFullDatabase();
    res.json({ ok: true, profile: dataset.profile, webKnowledgeCount: countWebKnowledge() });
  });

  app.get('/api/local-llm/knowledge', requireAuth, requirePermission('canView'), (_req: AuthenticatedRequest, res: Response) => {
    res.json({ ok: true, knowledge: listWebKnowledge(120) });
  });

  app.post('/api/local-llm/research', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    if (actor.role !== 'super_admin' && !actor.permissions.canEdit) {
      res.status(403).json({
        ok: false,
        error: 'Edit or Super Admin permission is required to trigger external web research.',
      });
      return;
    }
    const body = (req.body || {}) as { topic?: unknown; sourceUrl?: unknown };
    const topic = truncateStr(body.topic, 200);
    const sourceUrl = truncateStr(body.sourceUrl, 400);
    if (!topic && !sourceUrl) {
      res.status(400).json({ ok: false, error: 'Provide a topic or trusted official URL to research.' });
      return;
    }

    try {
      const result = await gatherAndLearnFromWeb({
        topic,
        sourceUrl: sourceUrl || undefined,
        autoLearned: false,
      });
      if (!result.learned) {
        res.status(422).json({
          ok: false,
          error: result.error || 'Could not gather external knowledge for this topic.',
          sourcesChecked: result.sourcesChecked,
        });
        return;
      }

      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'AI_WEB_KNOWLEDGE_LEARNED',
        target: result.learned.id,
        details: `Gathered external knowledge for "${result.learned.topic}" from ${result.learned.sourceName}.`,
        ipAddress: extractClientIp(req),
      });

      res.json({
        ok: true,
        learned: result.learned,
        sourcesChecked: result.sourcesChecked,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'External research failed.',
      });
    }
  });

  app.post('/api/local-llm/knowledge/auto-learn', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    if (actor.role !== 'super_admin' && !actor.permissions.canEdit) {
      res.status(403).json({
        ok: false,
        error: 'Edit or Super Admin permission is required to run autonomous self-learning.',
      });
      return;
    }
    const maxTopicsRaw = Number((req.body as { maxTopics?: unknown })?.maxTopics || 4);
    const maxTopics = Math.max(1, Math.min(8, Number.isNaN(maxTopicsRaw) ? 4 : Math.floor(maxTopicsRaw)));

    try {
      const dataset = loadAndAnalyzeFullDatabase();
      const cycle = await runAutonomousLearningCycle(dataset.profile, maxTopics);

      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'AI_AUTONOMOUS_LEARNING_CYCLE',
        target: `${cycle.learned.length} topics`,
        details: `Autonomously gathered ${cycle.learned.length}/${cycle.attempted.length} external knowledge topics (${cycle.skippedAlreadyFresh} already up-to-date).`,
        ipAddress: extractClientIp(req),
      });

      res.json({
        ok: true,
        ...cycle,
        totalKnowledgeCount: countWebKnowledge(),
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Autonomous learning cycle failed.',
      });
    }
  });

  app.delete('/api/local-llm/knowledge/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    if (actor.role !== 'super_admin' && !actor.permissions.canEdit && !actor.permissions.canDelete) {
      res.status(403).json({
        ok: false,
        error: 'Edit, Delete, or Super Admin permission is required to remove learned knowledge.',
      });
      return;
    }
    const id = truncateStr(req.params.id, 64);
    if (!SAFE_ID_REGEX.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid knowledge ID.' });
      return;
    }
    const deleted = deleteWebKnowledgeRecord(id);
    if (!deleted) {
      res.status(404).json({ ok: false, error: 'Learned knowledge item not found.' });
      return;
    }
    writeAuditLog({
      actorId: actor.id,
      actorUsername: actor.username,
      actorRole: actor.role,
      action: 'AI_WEB_KNOWLEDGE_DELETED',
      target: id,
      details: `Removed learned web knowledge item ${id}.`,
      ipAddress: extractClientIp(req),
    });
    res.json({ ok: true, id });
  });

  app.get('/api/local-llm/memories', requireAuth, requirePermission('canView'), (_req: AuthenticatedRequest, res: Response) => {
    const memories = listAiLearningMemories(150);
    res.json({ ok: true, memories });
  });

  app.post('/api/local-llm/memories', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    if (actor.role !== 'super_admin' && !actor.permissions.canEdit) {
      res.status(403).json({
        ok: false,
        error: 'Edit or Super Admin permission is required to teach or save AI rules.',
      });
      return;
    }
    const body = (req.body || {}) as {
      kind?: unknown;
      questionPattern?: unknown;
      filters?: unknown;
      ruleNote?: unknown;
    };
    const kindRaw = String(body.kind || 'query_example').trim();
    const kind: 'query_example' | 'term_rule' | 'insight_note' =
      kindRaw === 'term_rule' || kindRaw === 'insight_note' ? kindRaw : 'query_example';
    const questionPattern = truncateStr(body.questionPattern, 300);
    const ruleNote = truncateStr(body.ruleNote, 300);
    if (!questionPattern) {
      res.status(400).json({ ok: false, error: 'Question phrase or college term is required.' });
      return;
    }

    try {
      const dataset = loadAndAnalyzeFullDatabase();
      const rawFilters =
        body.filters && typeof body.filters === 'object' && !Array.isArray(body.filters)
          ? (body.filters as Record<string, unknown>)
          : {};
      const cleanFilters = sanitizeUniversalFilter(rawFilters, dataset.profile);
      const saved = saveAiLearningMemory({
        kind,
        questionPattern,
        filters: cleanFilters,
        ruleNote,
        actorUsername: actor.username,
      });

      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'AI_MEMORY_SAVED',
        target: saved.id,
        details: `Saved local AI ${saved.kind} for "${saved.questionPattern}".`,
        ipAddress: extractClientIp(req),
      });

      res.json({ ok: true, memory: saved });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to save learning memory.',
      });
    }
  });

  app.delete('/api/local-llm/memories/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    if (actor.role !== 'super_admin' && !actor.permissions.canEdit && !actor.permissions.canDelete) {
      res.status(403).json({
        ok: false,
        error: 'Edit, Delete, or Super Admin permission is required to remove AI rules.',
      });
      return;
    }
    const id = truncateStr(req.params.id, 64);
    if (!SAFE_ID_REGEX.test(id)) {
      res.status(400).json({ ok: false, error: 'Invalid memory ID.' });
      return;
    }
    const deleted = deleteAiLearningMemory(id);
    if (!deleted) {
      res.status(404).json({ ok: false, error: 'Learning rule not found.' });
      return;
    }
    writeAuditLog({
      actorId: actor.id,
      actorUsername: actor.username,
      actorRole: actor.role,
      action: 'AI_MEMORY_DELETED',
      target: id,
      details: `Deleted local AI learning rule ${id}.`,
      ipAddress: extractClientIp(req),
    });
    res.json({ ok: true, id });
  });

  app.post('/api/local-llm/select-model', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.authUser!;
    if (actor.role !== 'super_admin' && !actor.permissions.canEdit) {
      res.status(403).json({ ok: false, error: 'Edit or Super Admin permission is required to change the local model.' });
      return;
    }
    const model = truncateStr((req.body as { model?: unknown })?.model, 80);
    if (!model) {
      res.status(400).json({ ok: false, error: 'Model name is required.' });
      return;
    }
    try {
      const activeModel = setActiveLocalLlmModel(model);
      writeAuditLog({
        actorId: actor.id,
        actorUsername: actor.username,
        actorRole: actor.role,
        action: 'LOCAL_LLM_MODEL_SELECTED',
        target: activeModel,
        details: `Switched local Ollama model to ${activeModel}.`,
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true, activeModel });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : 'Invalid model name.' });
    }
  });

  app.post('/api/local-llm/ask', requireAuth, requirePermission('canView'), async (req: AuthenticatedRequest, res: Response) => {
    const body = (req.body || {}) as {
      mode?: unknown;
      prompt?: unknown;
      noticeType?: unknown;
      cohortCourse?: unknown;
      cohortBatch?: unknown;
      overrideFilters?: unknown;
      allowWebLearning?: unknown;
    };
    const mode = String(body.mode || 'search');
    const prompt = truncateStr(body.prompt, 600);
    const cohortCourse = truncateStr(body.cohortCourse || 'ALL', 60);
    const cohortBatch = truncateStr(body.cohortBatch || 'ALL', 32);
    const allowWebLearning = body.allowWebLearning !== false;

    if (mode !== 'search' && mode !== 'summary' && mode !== 'notice') {
      res.status(400).json({ ok: false, error: 'Invalid mode. Use search, summary, or notice.' });
      return;
    }

    try {
      if (mode === 'search') {
        const started = Date.now();
        // Step 1: Read & analyze the live full SQLite database first
        const dataset = loadAndAnalyzeFullDatabase();

        const hasOverride =
          body.overrideFilters &&
          typeof body.overrideFilters === 'object' &&
          !Array.isArray(body.overrideFilters);

        if (!prompt && !hasOverride) {
          res.status(400).json({ ok: false, error: 'Enter a plain-English question to analyze student records or research external topics.' });
          return;
        }

        // Branch A: Outside-world / legal / university / conceptual knowledge question
        if (!hasOverride && isExternalKnowledgeQuestion(prompt)) {
          let knowledgeHits: WebKnowledgeRecord[] = searchLocalWebKnowledge(prompt, 3);
          let newlyLearned = false;
          let webNote = '';

          if (knowledgeHits.length === 0 && allowWebLearning) {
            const gathered = await gatherAndLearnFromWeb({
              topic: prompt,
              autoLearned: true,
            });
            if (gathered.learned) {
              knowledgeHits = [gathered.learned];
              newlyLearned = true;
              webNote = `Autonomously gathered from ${gathered.learned.sourceName} and saved to local knowledge memory.`;
            } else if (gathered.error) {
              webNote = gathered.error;
            }
          } else if (knowledgeHits.length > 0) {
            webNote = `Answered using previously learned external knowledge (${knowledgeHits[0].sourceName}).`;
          }

          const synthesized = await answerWithLearnedKnowledge({
            question: prompt,
            records: knowledgeHits,
            profile: dataset.profile,
            newlyLearned,
          });

          res.json({
            ok: true,
            mode: 'search',
            responseType: 'knowledge',
            engine: synthesized.engine,
            model: synthesized.model,
            durationMs: Date.now() - started,
            note: webNote || 'Answered from local learned knowledge.',
            answer: synthesized.answer,
            newlyLearned,
            knowledgeSources: knowledgeHits,
            filters: {},
            intent: 'knowledge',
            groupBy: null,
            totalMatched: 0,
            matchedStats: null,
            breakdown: [],
            students: [],
            dbProfile: dataset.profile,
            webKnowledgeCount: countWebKnowledge(),
            memoriesUsed: [],
          });
          return;
        }

        let finalFilters: UniversalStudentFilter;
        let engine: 'learned-memory' | 'ollama' | 'offline-rules' | 'manual-filter' = 'offline-rules';
        let model = 'built-in-rules';
        let durationMs = 0;
        let note = '';
        let ollamaOnline = false;
        let memoriesUsed: Array<{ id: string; kind: string; questionPattern: string }> = [];

        if (hasOverride) {
          finalFilters = sanitizeUniversalFilter(
            body.overrideFilters as Record<string, unknown>,
            dataset.profile,
          );
          engine = 'manual-filter';
          model = 'admin-refined';
          durationMs = Date.now() - started;
          note = `Executed admin-refined filters across ${dataset.profile.totalStudents} live database records.`;
        } else {
          // Step 2: Deterministic full-DB-aware parse + retrieve learned memory rules
          const parsedOffline = parseUniversalQueryOffline(prompt, dataset.profile);
          const memoryCtx = retrieveAndApplyMemories(prompt, parsedOffline);

          // Step 3: Translate with full DB profile + few-shot memory (Ollama when online, instant rules when offline)
          const translated = await translateUniversalQuery({
            query: prompt,
            profile: dataset.profile,
            baseFilter: memoryCtx.filterWithMemories,
            exactMemoryHit: memoryCtx.exactMemoryHit,
            matchedTermRules: memoryCtx.matchedTermRules,
            fewShotExamples: memoryCtx.fewShotExamples,
          });

          finalFilters = translated.filters;
          engine = translated.engine;
          model = translated.model;
          durationMs = translated.durationMs;
          note = translated.note;
          ollamaOnline = translated.ollamaOnline;
          memoriesUsed = [
            ...(memoryCtx.exactMemoryHit ? [memoryCtx.exactMemoryHit] : []),
            ...memoryCtx.matchedTermRules,
          ].map((m) => ({
            id: m.id,
            kind: m.kind,
            questionPattern: m.questionPattern,
          }));
        }

        // Step 4: Deterministic execution over live SQLite dataset
        const execution = executeUniversalStudentQuery(dataset, finalFilters);

        // Unverified AI query parses are NOT auto-promoted into trusted memory;
        // administrators must explicitly approve or correct them via feedback / Teach AI.

        // Step 6: Optional concise narration strictly from verified numbers (zero PII)
        const answer = await narrateUniversalAnswer({
          query: prompt,
          profile: dataset.profile,
          execution,
          useOllama: ollamaOnline,
        });

        // Also attach any relevant learned external knowledge hints if present locally
        const relatedKnowledge = searchLocalWebKnowledge(prompt, 2);

        res.json({
          ok: true,
          mode: 'search',
          responseType: 'students',
          engine,
          model,
          durationMs,
          note,
          answer,
          filters: finalFilters,
          intent: execution.intent,
          groupBy: execution.groupBy,
          totalMatched: execution.totalMatched,
          matchedStats: execution.matchedStats,
          breakdown: execution.breakdown,
          students: execution.students,
          dbProfile: dataset.profile,
          webKnowledgeCount: countWebKnowledge(),
          knowledgeSources: relatedKnowledge,
          memoriesUsed,
        });
        return;
      }

      const snapshot = buildAggregateSnapshotForLlm(cohortCourse, cohortBatch);

      if (mode === 'summary') {
        const out = await generateAcademicSummary(snapshot, prompt || undefined);
        res.json({
          ok: true,
          mode: 'summary',
          engine: out.engine,
          model: out.model,
          durationMs: out.durationMs,
          text: out.text,
          snapshot,
        });
        return;
      }

      // mode === 'notice'
      const noticeType = truncateStr(body.noticeType || 'Academic Circular', 80);
      const out = await draftCollegeNotice({
        noticeType,
        instructions: prompt,
        snapshot,
      });
      res.json({
        ok: true,
        mode: 'notice',
        engine: out.engine,
        model: out.model,
        durationMs: out.durationMs,
        text: out.text,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Local assistant request failed.',
      });
    }
  });

  // --- Automated Management Hub, Action & Undo Journal, Shared Settings & Daily Briefing ---

  app.get('/api/automation/needs-attention', requireAuth, requirePermission('canView'), (_req: Request, res: Response) => {
    try {
      const settings = getAutomationSettings();
      const feed = getIdentityNeedsAttentionSummary({
        pendingRegNoMaxDays: settings.prefs.pendingRegNoMaxDays,
        unmatchedWalkinMaxDays: settings.prefs.unmatchedWalkinMaxDays,
      });
      res.json({ ok: true, feed });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactAadhaarInString(err instanceof Error ? err.message : 'Failed to build needs-attention feed.'),
      });
    }
  });

  app.get('/api/automation/summary', requireAuth, requirePermission('canView'), (req: AuthenticatedRequest, res: Response) => {
    try {
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      const summary = buildAndSaveDailySummary(req.authUser?.username || 'staff', force);
      res.json({ ok: true, summary });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to build daily summary.',
      });
    }
  });

  app.get('/api/automation/runs', requireAuth, requirePermission('canView'), (req: Request, res: Response) => {
    try {
      const limit = Number(req.query.limit) || 30;
      const runs = listAutomationRuns(limit);
      res.json({ ok: true, runs });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to load automation runs.',
      });
    }
  });

  app.get('/api/automation/runs/:id', requireAuth, requirePermission('canView'), (req: Request, res: Response) => {
    try {
      const run = getAutomationRunById(sanitizeId(req.params.id), true);
      if (!run) {
        res.status(404).json({ ok: false, error: 'Automation run not found.' });
        return;
      }
      res.json({ ok: true, run });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to load automation run details.',
      });
    }
  });

  app.post('/api/automation/run-check', requireAuth, requirePermission('canEdit'), (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = runWholeSoftwareAutoCheck({
        triggerSource: 'manual',
        actorUsername: req.authUser!.username,
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to execute automatic check.',
      });
    }
  });

  app.post('/api/automation/runs/:id/undo', requireAuth, requirePermission('canEdit'), (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = (req.body || {}) as { reason?: string };
      const out = undoAutomationRun({
        runId: sanitizeId(req.params.id),
        actorUsername: req.authUser!.username,
        reason: body.reason,
        ipAddress: extractClientIp(req),
      });
      res.json(out);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to undo automation run.';
      const status = msg.startsWith('NOT_FOUND:') ? 404 : msg.startsWith('CONFLICT:') ? 409 : 400;
      res.status(status).json({
        ok: false,
        error: msg.replace(/^(NOT_FOUND|CONFLICT):\s*/, ''),
      });
    }
  });

  app.get('/api/automation/settings', requireAuth, requirePermission('canView'), (_req: Request, res: Response) => {
    try {
      res.json({ ok: true, settings: getAutomationSettings() });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to load automation settings.',
      });
    }
  });

  app.put('/api/automation/settings', requireAuth, requirePermission('canEdit'), (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = (req.body || {}) as {
        prefs?: Record<string, unknown>;
        scholarshipRules?: Record<string, unknown>;
      };
      const settings = updateAutomationSettings({
        prefs: body.prefs as Record<string, unknown> | undefined,
        scholarshipRules: body.scholarshipRules as Record<string, unknown> | undefined,
        actorUsername: req.authUser!.username,
        ipAddress: extractClientIp(req),
      });
      res.json({ ok: true, settings });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to update automation settings.',
      });
    }
  });

  // Explicit JSON error handler for malformed JSON payloads and /api/* errors
  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status =
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    const message =
      err instanceof SyntaxError || (typeof err === 'object' && err !== null && (err as { type?: string }).type === 'entity.parse.failed')
        ? 'Invalid JSON request payload.'
        : err instanceof Error
          ? err.message
          : 'Unexpected server error.';
    if (!res.headersSent) {
      res.status(status >= 400 && status < 600 ? status : 500).json({
        ok: false,
        error: message,
      });
    }
  });

  // Explicit JSON 404 handler for any unknown /api/* route (prevents empty 0-byte Vite 404s)
  app.all('/api/*', (_req: Request, res: Response) => {
    res.status(404).json({
      ok: false,
      error: 'API route not found on the running server. If you recently updated the code locally, restart the server (Ctrl+C then npm run dev).',
    });
  });

  // Mount Vite middlewares in development, or static dist in production
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const setHtmlNoCacheHeaders = (res: Response) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    };
    app.use(
      express.static(distDir, {
        index: false,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            setHtmlNoCacheHeaders(res);
          }
        },
      }),
    );
    app.get('*', (_req: Request, res: Response) => {
      setHtmlNoCacheHeaders(res);
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  try {
    const reconciled = reconcileCohortDiscontinuations(null, null);
    if (reconciled > 0) {
      console.log(`Cohort discontinuation reconciliation updated ${reconciled} student record(s).`);
    }
  } catch (err) {
    console.warn('Startup cohort discontinuation check skipped:', err instanceof Error ? err.message : err);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `RGIL Student Records server running on http://localhost:${PORT} (DB: ${DB_PATH_RESOLVED})`,
    );
    if (ENV_LOAD_INFO.loadedEnvFiles.length > 0) {
      console.log(`Loaded env files: ${ENV_LOAD_INFO.loadedEnvFiles.join(', ')}`);
    } else if (ENV_LOAD_INFO.hasEnvTxtMistake) {
      console.warn(
        'WARNING: Found ".env.txt" instead of ".env". Rename ".env.txt" to ".env" so server settings load.',
      );
    } else {
      console.warn(
        'Note: No .env file found in project root (only .env.example exists). Copy .env.example to .env to configure settings.',
      );
    }
    const llmCfg = getLocalLlmConfig();
    console.log(
      `Offline Engine Ready | Local Ollama LLM: ${llmCfg.activeModel} @ ${llmCfg.baseUrl} (keep_alive=${llmCfg.keepAlive})`,
    );
    // Optional non-blocking warmup so active Ollama model stays resident in RAM when available
    if (process.env.OLLAMA_WARMUP !== '0') {
      void warmUpOllamaModel();
    }
    startAutomationScheduler();
  });
}

void startServer();
