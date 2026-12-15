import {
  classifyCgpa,
  classifyStudentClass,
  courseKeyOf,
  isBatchValidForCourse,
} from '../data/aknuCatalog';
import type {
  ExamScheduleRecord,
  NavPage,
  PaperResultRecord,
  StudentRecord,
} from '../types/academic';

/**
 * 100% Offline Rule-Based Academic Intelligence & Automation Engine.
 * Operates strictly on local database records and configurable administrative rules.
 * Zero external AI APIs, zero network calls, zero cloud dependencies.
 */

export interface ScholarshipRulesConfig {
  eligibleCastes: string[];
  eligibleQuotas: string[];
  includeEwsSpecialCategory: boolean;
  maxArrearsAllowed: number; // -1 = no limit
  minCgpa: number; // 0 = no minimum
  requireAadhaar: boolean;
  excludeDiscontinued: boolean;
}

export const DEFAULT_SCHOLARSHIP_RULES: ScholarshipRulesConfig = {
  eligibleCastes: ['SC', 'ST', 'BC-A', 'BC-B', 'BC-C', 'BC-D', 'BC-E', 'EBC', 'KAPU', 'MINORITY'],
  eligibleQuotas: ['Convener'],
  includeEwsSpecialCategory: true,
  maxArrearsAllowed: 2,
  minCgpa: 0,
  requireAadhaar: true,
  excludeDiscontinued: true,
};

const RULES_STORAGE_KEY = 'rgil_offline_scholarship_rules_v1';

export function loadScholarshipRules(): ScholarshipRulesConfig {
  try {
    const raw = localStorage.getItem(RULES_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SCHOLARSHIP_RULES };
    const parsed = JSON.parse(raw) as Partial<ScholarshipRulesConfig>;
    return {
      eligibleCastes: Array.isArray(parsed.eligibleCastes)
        ? parsed.eligibleCastes.map((c) => String(c).trim()).filter(Boolean)
        : [...DEFAULT_SCHOLARSHIP_RULES.eligibleCastes],
      eligibleQuotas: Array.isArray(parsed.eligibleQuotas)
        ? parsed.eligibleQuotas.map((q) => String(q).trim()).filter(Boolean)
        : [...DEFAULT_SCHOLARSHIP_RULES.eligibleQuotas],
      includeEwsSpecialCategory:
        typeof parsed.includeEwsSpecialCategory === 'boolean'
          ? parsed.includeEwsSpecialCategory
          : DEFAULT_SCHOLARSHIP_RULES.includeEwsSpecialCategory,
      maxArrearsAllowed:
        typeof parsed.maxArrearsAllowed === 'number'
          ? parsed.maxArrearsAllowed
          : DEFAULT_SCHOLARSHIP_RULES.maxArrearsAllowed,
      minCgpa:
        typeof parsed.minCgpa === 'number'
          ? parsed.minCgpa
          : DEFAULT_SCHOLARSHIP_RULES.minCgpa,
      requireAadhaar:
        typeof parsed.requireAadhaar === 'boolean'
          ? parsed.requireAadhaar
          : DEFAULT_SCHOLARSHIP_RULES.requireAadhaar,
      excludeDiscontinued:
        typeof parsed.excludeDiscontinued === 'boolean'
          ? parsed.excludeDiscontinued
          : DEFAULT_SCHOLARSHIP_RULES.excludeDiscontinued,
    };
  } catch {
    return { ...DEFAULT_SCHOLARSHIP_RULES };
  }
}

export function saveScholarshipRules(rules: ScholarshipRulesConfig): void {
  try {
    localStorage.setItem(RULES_STORAGE_KEY, JSON.stringify(rules));
  } catch {
    // Ignore storage quota errors
  }
}

export interface ScholarshipCandidateEval {
  student: StudentRecord;
  eligibleByRules: boolean;
  currentlyMarkedYes: boolean;
  matchedReasons: string[];
  failedReasons: string[];
  mismatchType: 'unmarked_eligible' | 'marked_but_ineligible' | 'aligned';
}

export interface ScholarshipEvaluationReport {
  eligibleCount: number;
  unmarkedEligible: ScholarshipCandidateEval[];
  markedButIneligible: ScholarshipCandidateEval[];
  alignedEligible: ScholarshipCandidateEval[];
  allEvaluations: ScholarshipCandidateEval[];
}

function normToken(s: string): string {
  return String(s || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ');
}

function isMarkedScholarshipYes(val: string): boolean {
  const v = normToken(val);
  if (!v) return false;
  if (v === 'NO' || v === 'NOT ELIGIBLE' || v === 'NONE' || v === 'N/A' || v === 'NA') return false;
  return true;
}

export function evaluateScholarshipEligibility(
  students: StudentRecord[],
  rules: ScholarshipRulesConfig,
): ScholarshipEvaluationReport {
  const casteSet = new Set(rules.eligibleCastes.map(normToken));
  const quotaSet = new Set(rules.eligibleQuotas.map(normToken));

  const allEvaluations: ScholarshipCandidateEval[] = [];
  const unmarkedEligible: ScholarshipCandidateEval[] = [];
  const markedButIneligible: ScholarshipCandidateEval[] = [];
  const alignedEligible: ScholarshipCandidateEval[] = [];

  for (const s of students) {
    const matchedReasons: string[] = [];
    const failedReasons: string[] = [];

    if (rules.excludeDiscontinued && s.status === 'Discontinued') {
      failedReasons.push('Discontinued status');
    }

    const quotaNorm = normToken(s.admissionCategory);
    if (quotaSet.size > 0) {
      if (!quotaNorm) {
        failedReasons.push('Admission quota missing');
      } else if (
        Array.from(quotaSet).some((q) => quotaNorm.includes(q) || q.includes(quotaNorm))
      ) {
        matchedReasons.push(`Quota: ${s.admissionCategory}`);
      } else {
        failedReasons.push(`Quota "${s.admissionCategory}" not in rule`);
      }
    }

    const casteNorm = normToken(s.caste);
    const specialNorm = normToken(s.specialCategory || '');
    const isEwsSpecial = rules.includeEwsSpecialCategory && specialNorm.includes('EWS');
    if (casteSet.size > 0) {
      if (isEwsSpecial) {
        matchedReasons.push('EWS Special Category');
      } else if (
        casteNorm &&
        Array.from(casteSet).some(
          (c) => casteNorm === c || casteNorm.startsWith(`${c}-`) || casteNorm.startsWith(`${c} `),
        )
      ) {
        matchedReasons.push(`Caste: ${s.caste}`);
      } else {
        failedReasons.push(casteNorm ? `Caste "${s.caste}" outside rule` : 'Caste missing');
      }
    }

    if (rules.maxArrearsAllowed >= 0 && s.arrearsCount > rules.maxArrearsAllowed) {
      failedReasons.push(`${s.arrearsCount} arrears (max ${rules.maxArrearsAllowed})`);
    }

    if (rules.minCgpa > 0 && s.semestersEntered > 0 && s.cgpa < rules.minCgpa) {
      failedReasons.push(`CGPA ${s.cgpa.toFixed(2)} below ${rules.minCgpa.toFixed(2)}`);
    }

    if (rules.requireAadhaar && !String(s.aadhaarMasked || '').trim()) {
      failedReasons.push('Missing Aadhaar number');
    }

    const eligibleByRules = failedReasons.length === 0;
    const currentlyMarkedYes = isMarkedScholarshipYes(s.scholarship);
    const mismatchType: ScholarshipCandidateEval['mismatchType'] =
      eligibleByRules && !currentlyMarkedYes
        ? 'unmarked_eligible'
        : !eligibleByRules && currentlyMarkedYes
          ? 'marked_but_ineligible'
          : 'aligned';

    const item: ScholarshipCandidateEval = {
      student: s,
      eligibleByRules,
      currentlyMarkedYes,
      matchedReasons,
      failedReasons,
      mismatchType,
    };
    allEvaluations.push(item);
    if (mismatchType === 'unmarked_eligible') unmarkedEligible.push(item);
    else if (mismatchType === 'marked_but_ineligible') markedButIneligible.push(item);
    else if (eligibleByRules) alignedEligible.push(item);
  }

  return {
    eligibleCount: unmarkedEligible.length + alignedEligible.length,
    unmarkedEligible,
    markedButIneligible,
    alignedEligible,
    allEvaluations,
  };
}

export interface DuplicateGroup {
  reason: 'Aadhaar Number' | 'LAWCET Hall Ticket' | 'Mobile Number' | 'Name + Father + DOB';
  key: string;
  students: StudentRecord[];
}

export interface BatchCourseMismatch {
  student: StudentRecord;
  issue: string;
}

export interface MissingFieldSummary {
  field: string;
  count: number;
  studentIds: string[];
}

export interface StaleClassificationItem {
  student: StudentRecord;
  storedClass: string;
  expectedClass: string;
  storedPercentage: number;
  expectedPercentage: number;
}

export interface DataQualityReport {
  duplicates: DuplicateGroup[];
  batchMismatches: BatchCourseMismatch[];
  missingFields: MissingFieldSummary[];
  staleClassifications: StaleClassificationItem[];
  totalAnomalies: number;
  completenessScore: number;
}

export function detectStudentAnomalies(
  rawStudents: StudentRecord[],
): DataQualityReport {
  const active = rawStudents.filter((s) => !s.deleted);
  const duplicates: DuplicateGroup[] = [];

  const groupByKey = (
    reason: DuplicateGroup['reason'],
    extractor: (s: StudentRecord) => string,
  ) => {
    const map = new Map<string, StudentRecord[]>();
    for (const s of active) {
      const k = extractor(s);
      if (!k) continue;
      const list = map.get(k) || [];
      list.push(s);
      map.set(k, list);
    }
    for (const [key, list] of map.entries()) {
      if (list.length > 1) {
        duplicates.push({ reason, key, students: list });
      }
    }
  };

  groupByKey('Aadhaar Number', (s) => {
    const digits = String(s.aadhaarMasked || '').replace(/\D/g, '');
    return digits.length >= 8 ? digits : '';
  });

  groupByKey('LAWCET Hall Ticket', (s) => {
    const clean = String(s.lawcetHallTicket || '').trim().toUpperCase().replace(/\s+/g, '');
    return clean.length >= 6 ? clean : '';
  });

  groupByKey('Mobile Number', (s) => {
    const digits = String(s.mobile || '').replace(/\D/g, '');
    return digits.length === 10 ? digits : '';
  });

  groupByKey('Name + Father + DOB', (s) => {
    const name = normToken(s.fullName);
    const father = normToken(s.fatherName);
    const dob = normToken(s.dob);
    return name && father && dob ? `${name} · ${father} · ${dob}` : '';
  });

  const batchMismatches: BatchCourseMismatch[] = [];
  const staleClassifications: StaleClassificationItem[] = [];

  const missingMap: Record<string, string[]> = {
    'Aadhaar Number': [],
    'APAAR ID': [],
    'Mobile Number': [],
    'Date of Birth': [],
    'Gender': [],
    'Admission Quota': [],
    'Caste Category': [],
    'Student Photograph': [],
  };

  let filledChecks = 0;
  const totalChecks = active.length * Object.keys(missingMap).length;

  for (const s of active) {
    if (!isBatchValidForCourse(s.batch, s.course)) {
      batchMismatches.push({
        student: s,
        issue: `Batch "${s.batch}" span does not match ${s.course}`,
      });
    }

    const cKey = courseKeyOf(s.course, s.regNo);
    const expectedClass = classifyStudentClass(cKey, s.cgpa, s.arrearsCount, s.semestersEntered);
    const expectedPct = s.cgpa > 0 ? Number((s.cgpa * 10).toFixed(2)) : 0;
    if (
      (s.studentClass || '') !== expectedClass ||
      (s.cgpa > 0 && Math.abs((s.percentage || 0) - expectedPct) > 0.05)
    ) {
      staleClassifications.push({
        student: s,
        storedClass: s.studentClass || 'Unclassified',
        expectedClass,
        storedPercentage: s.percentage || 0,
        expectedPercentage: expectedPct,
      });
    }

    const checks: Array<[keyof typeof missingMap, boolean]> = [
      ['Aadhaar Number', Boolean(String(s.aadhaarMasked || '').trim())],
      ['APAAR ID', Boolean(String(s.apaarId || '').trim())],
      ['Mobile Number', Boolean(String(s.mobile || '').trim())],
      ['Date of Birth', Boolean(String(s.dob || '').trim())],
      ['Gender', Boolean(String(s.gender || '').trim())],
      ['Admission Quota', Boolean(String(s.admissionCategory || '').trim())],
      ['Caste Category', Boolean(String(s.caste || '').trim())],
      ['Student Photograph', Boolean(String(s.passportPhotoUrl || '').trim())],
    ];
    for (const [label, ok] of checks) {
      if (ok) filledChecks++;
      else missingMap[label].push(s.id);
    }
  }

  const missingFields: MissingFieldSummary[] = Object.entries(missingMap)
    .map(([field, studentIds]) => ({ field, count: studentIds.length, studentIds }))
    .filter((m) => m.count > 0)
    .sort((a, b) => b.count - a.count);

  const completenessScore =
    totalChecks > 0 ? Number(((filledChecks / totalChecks) * 100).toFixed(1)) : 100;

  return {
    duplicates,
    batchMismatches,
    missingFields,
    staleClassifications,
    totalAnomalies:
      duplicates.length + batchMismatches.length + staleClassifications.length,
    completenessScore,
  };
}

export interface OrganizationCohortRow {
  course: string;
  batch: string;
  total: number;
  active: number;
  discontinued: number;
  avgSemesters: number;
  avgCgpa: number;
  distinctionCount: number;
  firstClassCount: number;
  secondClassCount: number;
  passCount: number;
  failOrArrearsCount: number;
  quotaBreakdown: Record<string, number>;
  specialCategoryBreakdown: Record<string, number>;
  casteBreakdown: Record<string, number>;
}

export function buildOrganizationMatrix(students: StudentRecord[]): OrganizationCohortRow[] {
  const map = new Map<string, StudentRecord[]>();
  for (const s of students) {
    const key = `${s.course}::${s.batch}`;
    const list = map.get(key) || [];
    list.push(s);
    map.set(key, list);
  }

  return Array.from(map.entries())
    .map(([key, list]) => {
      const [course, batch] = key.split('::');
      const quotaBreakdown: Record<string, number> = {};
      const specialCategoryBreakdown: Record<string, number> = {};
      const casteBreakdown: Record<string, number> = {};

      let discontinued = 0;
      let semSum = 0;
      let cgpaSum = 0;
      let cgpaCount = 0;
      let distinctionCount = 0;
      let firstClassCount = 0;
      let secondClassCount = 0;
      let passCount = 0;
      let failOrArrearsCount = 0;

      for (const s of list) {
        if (s.status === 'Discontinued') discontinued++;
        semSum += s.semestersEntered || 0;
        if (s.cgpa > 0) {
          cgpaSum += s.cgpa;
          cgpaCount++;
        }
        const cls = s.arrearsCount > 0 ? 'Fail' : s.semestersEntered > 0 ? classifyCgpa(s.cgpa) : '';
        if (cls === 'Distinction') distinctionCount++;
        else if (cls === 'First Class') firstClassCount++;
        else if (cls === 'Second Class') secondClassCount++;
        else if (cls === 'Pass') passCount++;
        else if (cls === 'Fail') failOrArrearsCount++;

        const q = s.admissionCategory || 'Unspecified';
        quotaBreakdown[q] = (quotaBreakdown[q] || 0) + 1;

        const sc = s.specialCategory && s.specialCategory !== 'None' ? s.specialCategory : 'None';
        specialCategoryBreakdown[sc] = (specialCategoryBreakdown[sc] || 0) + 1;

        const cs = s.caste || 'Unspecified';
        casteBreakdown[cs] = (casteBreakdown[cs] || 0) + 1;
      }

      return {
        course,
        batch,
        total: list.length,
        active: list.length - discontinued,
        discontinued,
        avgSemesters: list.length > 0 ? Number((semSum / list.length).toFixed(1)) : 0,
        avgCgpa: cgpaCount > 0 ? Number((cgpaSum / cgpaCount).toFixed(2)) : 0,
        distinctionCount,
        firstClassCount,
        secondClassCount,
        passCount,
        failOrArrearsCount,
        quotaBreakdown,
        specialCategoryBreakdown,
        casteBreakdown,
      };
    })
    .sort((a, b) => b.batch.localeCompare(a.batch) || a.course.localeCompare(b.course));
}

export interface ExamTurnaroundForecast {
  overallAvgDays: number | null;
  byCourseAvgDays: Record<string, number>;
  fastestDays: number | null;
  slowestDays: number | null;
  declaredCount: number;
  pendingPredictions: Array<{
    exam: ExamScheduleRecord;
    daysElapsed: number;
    expectedDays: number | null;
    predictedResultDate: string;
    isOverdue: boolean;
  }>;
}

function addDaysIso(iso: string, days: number): string {
  const t = Date.parse(`${iso}T00:00:00Z`);
  if (Number.isNaN(t)) return '';
  return new Date(t + days * 86_400_000).toISOString().slice(0, 10);
}

export function analyzeExamTurnaround(
  examSchedules: ExamScheduleRecord[],
): ExamTurnaroundForecast {
  const declared = examSchedules.filter(
    (e) => e.status === 'Results Declared' && e.daysToResult !== null && e.daysToResult >= 0,
  );
  const overallAvgDays =
    declared.length > 0
      ? Math.round(declared.reduce((s, e) => s + (e.daysToResult ?? 0), 0) / declared.length)
      : null;

  const courseTotals = new Map<string, { sum: number; count: number }>();
  for (const e of declared) {
    const cur = courseTotals.get(e.course) || { sum: 0, count: 0 };
    cur.sum += e.daysToResult ?? 0;
    cur.count += 1;
    courseTotals.set(e.course, cur);
  }
  const byCourseAvgDays: Record<string, number> = {};
  for (const [course, val] of courseTotals.entries()) {
    byCourseAvgDays[course] = Math.round(val.sum / val.count);
  }

  const fastestDays =
    declared.length > 0 ? Math.min(...declared.map((e) => e.daysToResult ?? 0)) : null;
  const slowestDays =
    declared.length > 0 ? Math.max(...declared.map((e) => e.daysToResult ?? 0)) : null;

  const todayIso = new Date().toISOString().slice(0, 10);
  const todayMs = Date.parse(`${todayIso}T00:00:00Z`);

  const pendingPredictions = examSchedules
    .filter((e) => e.status !== 'Results Declared' && /^\d{4}-\d{2}-\d{2}$/.test(e.lastExamDate))
    .map((exam) => {
      const lastMs = Date.parse(`${exam.lastExamDate}T00:00:00Z`);
      const daysElapsed = Math.round((todayMs - lastMs) / 86_400_000);
      const expectedDays = byCourseAvgDays[exam.course] ?? overallAvgDays;
      const predictedResultDate =
        expectedDays !== null ? addDaysIso(exam.lastExamDate, expectedDays) : '';
      const isOverdue =
        expectedDays !== null && daysElapsed > expectedDays && exam.status === 'Completed';
      return {
        exam,
        daysElapsed,
        expectedDays,
        predictedResultDate,
        isOverdue,
      };
    })
    .sort((a, b) => b.daysElapsed - a.daysElapsed);

  return {
    overallAvgDays,
    byCourseAvgDays,
    fastestDays,
    slowestDays,
    declaredCount: declared.length,
    pendingPredictions,
  };
}

export interface AdminActionAlert {
  id: string;
  priority: 'high' | 'medium' | 'info';
  category: 'Examinations' | 'Scholarships' | 'Data Quality' | 'Academic';
  title: string;
  detail: string;
  targetPage: NavPage;
  ctaLabel: string;
}

export function generateAdminActionQueue(params: {
  students: StudentRecord[];
  results: PaperResultRecord[];
  examSchedules: ExamScheduleRecord[];
  scholarshipReport: ScholarshipEvaluationReport;
  qualityReport: DataQualityReport;
  examForecast: ExamTurnaroundForecast;
}): AdminActionAlert[] {
  const alerts: AdminActionAlert[] = [];

  const awaitingResults = params.examForecast.pendingPredictions.filter(
    (p) => p.exam.status === 'Completed',
  );
  const overdueExams = awaitingResults.filter((p) => p.isOverdue);

  if (overdueExams.length > 0) {
    alerts.push({
      id: 'overdue-exam-results',
      priority: 'high',
      category: 'Examinations',
      title: `${overdueExams.length} examination result${overdueExams.length === 1 ? '' : 's'} past historical turnaround average`,
      detail: `${overdueExams[0].exam.batch} Sem ${overdueExams[0].exam.semester} has been waiting ${overdueExams[0].daysElapsed} days since last exam (historical avg: ${overdueExams[0].expectedDays} days).`,
      targetPage: 'exams',
      ctaLabel: 'Update Result Date',
    });
  } else if (awaitingResults.length > 0) {
    alerts.push({
      id: 'awaiting-exam-results',
      priority: 'medium',
      category: 'Examinations',
      title: `${awaitingResults.length} completed exam${awaitingResults.length === 1 ? '' : 's'} awaiting result declaration date`,
      detail: `Record the university result declaration date to calculate exact exam-to-result turnaround days.`,
      targetPage: 'exams',
      ctaLabel: 'Open Examinations',
    });
  } else if (params.examSchedules.length === 0) {
    alerts.push({
      id: 'no-timetables-yet',
      priority: 'info',
      category: 'Examinations',
      title: 'Upload university examination timetables to activate turnaround tracking',
      detail: 'The offline timetable analyzer extracts exam dates, batches, and tracks days to result release.',
      targetPage: 'exams',
      ctaLabel: 'Upload Timetable',
    });
  }

  if (params.qualityReport.duplicates.length > 0) {
    alerts.push({
      id: 'duplicate-records',
      priority: 'high',
      category: 'Data Quality',
      title: `${params.qualityReport.duplicates.length} potential duplicate student group${params.qualityReport.duplicates.length === 1 ? '' : 's'} detected`,
      detail: `Matched by ${Array.from(new Set(params.qualityReport.duplicates.map((d) => d.reason))).join(', ')}. Review and deduplicate.`,
      targetPage: 'automation',
      ctaLabel: 'Inspect Duplicates',
    });
  }

  if (params.qualityReport.batchMismatches.length > 0) {
    alerts.push({
      id: 'batch-course-mismatch',
      priority: 'high',
      category: 'Data Quality',
      title: `${params.qualityReport.batchMismatches.length} student${params.qualityReport.batchMismatches.length === 1 ? '' : 's'} assigned a batch span incompatible with their course`,
      detail: 'B.A. LL.B. (5-Year) requires 5-year spans and LL.B. (3-Year) requires 3-year spans.',
      targetPage: 'automation',
      ctaLabel: 'Review Mismatches',
    });
  }

  if (params.scholarshipReport.unmarkedEligible.length > 0) {
    alerts.push({
      id: 'unmarked-scholarship',
      priority: 'medium',
      category: 'Scholarships',
      title: `${params.scholarshipReport.unmarkedEligible.length} student${params.scholarshipReport.unmarkedEligible.length === 1 ? '' : 's'} match scholarship eligibility rules but are not marked Yes`,
      detail: 'Review rule matches and apply scholarship eligibility tags in one click.',
      targetPage: 'automation',
      ctaLabel: 'Review Candidates',
    });
  }

  if (params.qualityReport.staleClassifications.length > 0) {
    alerts.push({
      id: 'stale-classifications',
      priority: 'medium',
      category: 'Academic',
      title: `${params.qualityReport.staleClassifications.length} stored record${params.qualityReport.staleClassifications.length === 1 ? '' : 's'} can be synced to updated CGPA classification thresholds`,
      detail: 'Persist Distinction (>=7.00), First Class (6.00–6.99), Second Class (5.00–5.99), Pass (4.00–4.99), and Fail (<4.00) to the database.',
      targetPage: 'automation',
      ctaLabel: 'Sync Classifications',
    });
  }

  const missingPhotos = params.qualityReport.missingFields.find(
    (m) => m.field === 'Student Photograph',
  );
  if (missingPhotos && missingPhotos.count > 0) {
    alerts.push({
      id: 'missing-photos',
      priority: 'info',
      category: 'Data Quality',
      title: `${missingPhotos.count} student${missingPhotos.count === 1 ? '' : 's'} missing passport photograph`,
      detail: 'Upload photographs in bulk named by Register Number from the Import & Sync page.',
      targetPage: 'upload',
      ctaLabel: 'Bulk Photo Upload',
    });
  }

  const studentsWithNoResults = params.students.filter(
    (s) => s.status !== 'Discontinued' && s.semestersEntered === 0,
  ).length;
  if (studentsWithNoResults > 0 && params.results.length > 0) {
    alerts.push({
      id: 'students-no-results',
      priority: 'info',
      category: 'Academic',
      title: `${studentsWithNoResults} active student${studentsWithNoResults === 1 ? '' : 's'} have no semester results recorded yet`,
      detail: 'Fetch results from AKNU or import semester result sheets.',
      targetPage: 'aknu',
      ctaLabel: 'Fetch AKNU Results',
    });
  }

  return alerts;
}
