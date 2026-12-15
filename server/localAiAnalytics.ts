/**
 * Full-Database Offline Analyzer, Universal Natural-Language Query Engine,
 * and Persistent Local Learning Memory (SQLite-backed).
 *
 * Design principles:
 * - 100% offline & deterministic data execution: Ollama NEVER runs raw SQL.
 * - Reads live schema & distinct values across students, results, readmissions,
 *   and exam schedules BEFORE interpreting any question.
 * - Handles arbitrary phrasing ("greater than 6 CGPA", "zero arrears", "oc catogory",
 *   "average CGPA by caste", "which subject has most failures", "readmitted students", etc.).
 * - Learns continuously from verified queries, admin corrections, and custom college
 *   terminology stored in `ai_learning_memory`.
 */

import crypto from 'node:crypto';
import { db } from './db.ts';

export type QueryIntent = 'list' | 'count' | 'aggregate' | 'compare';
export type GroupByDimension =
  | 'course'
  | 'batch'
  | 'caste'
  | 'gender'
  | 'district'
  | 'admissionCategory'
  | 'status'
  | 'studentClass'
  | 'bloodGroup'
  | 'subject';

export interface UniversalStudentFilter {
  intent?: QueryIntent;
  groupBy?: GroupByDimension | null;
  course?: 'B.A. LL.B. (5-Year)' | 'LL.B. (3-Year)' | null;
  batch?: string | null;
  gender?: 'Male' | 'Female' | 'Other' | null;
  status?: 'Provisional' | 'Final' | 'Arrears' | 'Discontinued' | null;
  scholarship?: 'Yes' | 'No' | null;
  admissionCategory?: string | null;
  caste?: string | null;
  specialCategory?: string | null;
  studentClass?: 'Distinction' | 'First Class' | 'Second Class' | 'Pass' | 'Fail' | null;
  district?: string | null;
  bloodGroup?: string | null;
  readmittedOnly?: boolean | null;
  transferStatus?: 'Readmitted' | 'Transferred In' | 'Transferred Out' | null;
  dobMonth?: number | null;
  failedSubject?: string | null;
  minCgpa?: number | null;
  minCgpaExclusive?: boolean | null;
  maxCgpa?: number | null;
  maxCgpaExclusive?: boolean | null;
  minPercentage?: number | null;
  maxPercentage?: number | null;
  minArrears?: number | null;
  maxArrears?: number | null;
  searchText?: string | null;
  sortBy?: 'cgpa_desc' | 'cgpa_asc' | 'arrears_desc' | 'regNo_asc' | 'name_asc' | 'percentage_desc' | null;
  limit?: number;
}

export interface BreakdownRow {
  label: string;
  count: number;
  avgCgpa: number;
  allClear: number;
  withArrears: number;
  extra?: string;
}

export interface FullDatabaseProfile {
  totalStudents: number;
  activeStudents: number;
  discontinuedStudents: number;
  readmittedStudents: number;
  totalResults: number;
  failedResultPapers: number;
  totalReadmissionHistory: number;
  totalExamSchedules: number;
  avgCgpa: number;
  allClearCount: number;
  withArrearsCount: number;
  scholarshipYesCount: number;
  courses: string[];
  batches: string[];
  castes: string[];
  districts: string[];
  bloodGroups: string[];
  admissionCategories: string[];
  specialCategories: string[];
  subjects: string[];
  topFailedSubjects: Array<{ subject: string; failCount: number; totalCount: number }>;
  learnedMemoryCount: number;
}

export interface AiLearningMemoryRecord {
  id: string;
  kind: 'query_example' | 'term_rule' | 'insight_note';
  questionPattern: string;
  normalizedKey: string;
  filters: UniversalStudentFilter;
  ruleNote: string;
  useCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface LoadedDatabaseDataset {
  students: Array<Record<string, unknown>>;
  results: Array<{
    studentId: string;
    regNo: string;
    semester: number;
    paperCode: string;
    subject: string;
    status: string;
  }>;
  readmissionRegSet: Set<string>;
  examCount: number;
  profile: FullDatabaseProfile;
}

const MONTH_MAP: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sept: 9,
  sep: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

export function normalizeMemoryKey(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s.+<>=-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

const PROFILE_CACHE_TTL_MS = 300_000; // 5 minutes (also invalidated on any DB write)
const DATASET_CACHE_TTL_MS = 60_000; // 1 minute (also invalidated on any DB write)

let cachedProfile: { data: FullDatabaseProfile; ts: number } | null = null;
let cachedDataset: { data: LoadedDatabaseDataset; ts: number } | null = null;

export function invalidateAnalyticsCache(): void {
  cachedProfile = null;
  cachedDataset = null;
}

/**
 * Lightweight, SQLite-aggregated database profile (ZERO full-table JS JSON parsing!).
 * Used by the Reasoning Engine & Dynamic SQL Planner so normal queries pay <1ms overhead.
 */
export function getCachedFullDatabaseProfile(
  forceRefresh = false,
): { profile: FullDatabaseProfile; cached: boolean } {
  if (!forceRefresh && cachedProfile && Date.now() - cachedProfile.ts < PROFILE_CACHE_TTL_MS) {
    return { profile: cachedProfile.data, cached: true };
  }
  if (!forceRefresh && cachedDataset && Date.now() - cachedDataset.ts < DATASET_CACHE_TTL_MS) {
    cachedProfile = { data: cachedDataset.data.profile, ts: Date.now() };
    return { profile: cachedDataset.data.profile, cached: true };
  }

  const aggRow = db
    .prepare(
      `SELECT
         COUNT(*) AS total_students,
         SUM(CASE WHEN status = 'Discontinued' THEN 1 ELSE 0 END) AS discontinued_students,
         SUM(CASE WHEN status != 'Discontinued' AND COALESCE(CAST(json_extract(data_json, '$.arrearsCount') AS INTEGER), 0) = 0 THEN 1 ELSE 0 END) AS all_clear_count,
         SUM(CASE WHEN status != 'Discontinued' AND COALESCE(CAST(json_extract(data_json, '$.arrearsCount') AS INTEGER), 0) > 0 THEN 1 ELSE 0 END) AS with_arrears_count,
         SUM(CASE WHEN LOWER(COALESCE(json_extract(data_json, '$.scholarship'), '')) = 'yes' THEN 1 ELSE 0 END) AS scholarship_yes_count,
         SUM(CASE WHEN COALESCE(json_extract(data_json, '$.transferStatus'), '') != '' OR COALESCE(json_extract(data_json, '$.readmissionOrderNo'), '') != '' THEN 1 ELSE 0 END) AS readmitted_inline,
         AVG(CASE WHEN COALESCE(CAST(json_extract(data_json, '$.cgpa') AS REAL), 0) > 0 THEN CAST(json_extract(data_json, '$.cgpa') AS REAL) END) AS avg_cgpa
       FROM students
       WHERE deleted = 0`,
    )
    .get() as unknown as Record<string, number | null>;

  const resAgg = db
    .prepare(
      `SELECT
         COUNT(*) AS total_results,
         SUM(CASE WHEN status != 'Pass' THEN 1 ELSE 0 END) AS failed_papers
       FROM results`,
    )
    .get() as unknown as { total_results?: number; failed_papers?: number };

  const histCountRow = db
    .prepare('SELECT COUNT(*) AS cnt, COUNT(DISTINCT reg_no) AS distinct_reg FROM readmission_history')
    .get() as unknown as { cnt?: number; distinct_reg?: number };

  const examCountRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM exam_schedules')
    .get() as unknown as { cnt?: number };

  const memCountRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM ai_learning_memory')
    .get() as unknown as { cnt?: number };

  const distinctCol = (sql: string): string[] =>
    (db.prepare(sql).all() as unknown as Array<{ v?: string }>)
      .map((r) => String(r.v || '').trim())
      .filter(Boolean);

  const courses = distinctCol(`SELECT DISTINCT course AS v FROM students WHERE deleted = 0 AND course != '' ORDER BY v ASC`);
  const batches = distinctCol(`SELECT DISTINCT batch AS v FROM students WHERE deleted = 0 AND batch != '' ORDER BY v DESC`);
  const castes = distinctCol(`SELECT DISTINCT UPPER(TRIM(COALESCE(json_extract(data_json, '$.caste'), ''))) AS v FROM students WHERE deleted = 0 AND v != '' ORDER BY v ASC LIMIT 40`);
  const districts = distinctCol(`SELECT DISTINCT TRIM(COALESCE(json_extract(data_json, '$.district'), '')) AS v FROM students WHERE deleted = 0 AND v != '' ORDER BY v ASC LIMIT 60`);
  const bloodGroups = distinctCol(`SELECT DISTINCT UPPER(TRIM(COALESCE(json_extract(data_json, '$.bloodGroup'), ''))) AS v FROM students WHERE deleted = 0 AND v != '' ORDER BY v ASC LIMIT 20`);
  const admissionCategories = distinctCol(`SELECT DISTINCT TRIM(COALESCE(json_extract(data_json, '$.admissionCategory'), '')) AS v FROM students WHERE deleted = 0 AND v != '' ORDER BY v ASC LIMIT 20`);
  const specialCategories = distinctCol(`SELECT DISTINCT TRIM(COALESCE(json_extract(data_json, '$.specialCategory'), '')) AS v FROM students WHERE deleted = 0 AND v != '' ORDER BY v ASC LIMIT 20`);

  const topFailedRows = db
    .prepare(
      `SELECT
         COALESCE(NULLIF(TRIM(json_extract(data_json, '$.subject')), ''), paper_code) AS subj,
         COUNT(*) AS total_cnt,
         SUM(CASE WHEN status != 'Pass' THEN 1 ELSE 0 END) AS fail_cnt
       FROM results
       GROUP BY subj
       HAVING fail_cnt > 0
       ORDER BY fail_cnt DESC
       LIMIT 12`,
    )
    .all() as unknown as Array<{ subj?: string; total_cnt?: number; fail_cnt?: number }>;

  const totalStudents = Number(aggRow?.total_students || 0);
  const discontinuedStudents = Number(aggRow?.discontinued_students || 0);
  const profile: FullDatabaseProfile = {
    totalStudents,
    activeStudents: Math.max(0, totalStudents - discontinuedStudents),
    discontinuedStudents,
    readmittedStudents: Math.max(
      Number(aggRow?.readmitted_inline || 0),
      Number(histCountRow?.distinct_reg || 0),
    ),
    totalResults: Number(resAgg?.total_results || 0),
    failedResultPapers: Number(resAgg?.failed_papers || 0),
    totalReadmissionHistory: Number(histCountRow?.cnt || 0),
    totalExamSchedules: Number(examCountRow?.cnt || 0),
    avgCgpa: Number(aggRow?.avg_cgpa || 0),
    allClearCount: Number(aggRow?.all_clear_count || 0),
    withArrearsCount: Number(aggRow?.with_arrears_count || 0),
    scholarshipYesCount: Number(aggRow?.scholarship_yes_count || 0),
    courses,
    batches,
    castes,
    districts,
    bloodGroups,
    admissionCategories,
    specialCategories,
    subjects: topFailedRows.map((r) => String(r.subj || '')).filter(Boolean),
    topFailedSubjects: topFailedRows.map((r) => ({
      subject: String(r.subj || ''),
      failCount: Number(r.fail_cnt || 0),
      totalCount: Number(r.total_cnt || 0),
    })),
    learnedMemoryCount: Number(memCountRow?.cnt || 0),
  };

  cachedProfile = { data: profile, ts: Date.now() };
  return { profile, cached: false };
}

/**
 * Loads live student, result, readmission, and exam data from SQLite
 * and builds a complete analytical profile. Cached for 60s and invalidated
 * automatically whenever institutional records are modified.
 */
export function loadAndAnalyzeFullDatabase(forceRefresh = false): LoadedDatabaseDataset {
  if (!forceRefresh && cachedDataset && Date.now() - cachedDataset.ts < DATASET_CACHE_TTL_MS) {
    return cachedDataset.data;
  }

  const studentRows = db
    .prepare('SELECT data_json FROM students WHERE deleted = 0')
    .all() as unknown as Array<{ data_json: string }>;

  const students: Array<Record<string, unknown>> = [];
  for (const r of studentRows) {
    try {
      const parsed = JSON.parse(String(r.data_json || '{}')) as Record<string, unknown>;
      if (!parsed.deleted) students.push(parsed);
    } catch {
      // skip corrupt json
    }
  }

  const resultRows = db
    .prepare('SELECT student_id, reg_no, semester, paper_code, status, data_json FROM results')
    .all() as unknown as Array<{
    student_id: string;
    reg_no: string;
    semester: number;
    paper_code: string;
    status: string;
    data_json: string;
  }>;

  const results = resultRows.map((r) => {
    let subject = '';
    try {
      const parsed = JSON.parse(String(r.data_json || '{}')) as { subject?: string };
      subject = String(parsed.subject || '').trim();
    } catch {
      subject = '';
    }
    return {
      studentId: String(r.student_id || ''),
      regNo: String(r.reg_no || ''),
      semester: Number(r.semester) || 0,
      paperCode: String(r.paper_code || ''),
      subject: subject || String(r.paper_code || ''),
      status: String(r.status || ''),
    };
  });

  const histRows = db
    .prepare('SELECT reg_no FROM readmission_history')
    .all() as unknown as Array<{ reg_no: string }>;
  const readmissionRegSet = new Set(histRows.map((h) => String(h.reg_no || '').trim()).filter(Boolean));

  const examCountRow = db
    .prepare('SELECT COUNT(*) as cnt FROM exam_schedules')
    .get() as unknown as { cnt: number };
  const examCount = Number(examCountRow?.cnt || 0);

  const memCountRow = db
    .prepare('SELECT COUNT(*) as cnt FROM ai_learning_memory')
    .get() as unknown as { cnt: number };
  const learnedMemoryCount = Number(memCountRow?.cnt || 0);

  const coursesSet = new Set<string>();
  const batchesSet = new Set<string>();
  const castesSet = new Set<string>();
  const districtsSet = new Set<string>();
  const bloodSet = new Set<string>();
  const quotaSet = new Set<string>();
  const specialSet = new Set<string>();

  let discontinuedStudents = 0;
  let readmittedStudents = 0;
  let scholarshipYesCount = 0;
  let allClearCount = 0;
  let withArrearsCount = 0;
  let cgpaSum = 0;
  let cgpaCount = 0;

  for (const s of students) {
    const course = String(s.course || '').trim();
    const batch = String(s.batch || '').trim();
    const caste = String(s.caste || '').trim().toUpperCase();
    const district = String(s.district || '').trim();
    const blood = String(s.bloodGroup || '').trim().toUpperCase();
    const quota = String(s.admissionCategory || '').trim();
    const special = String(s.specialCategory || '').trim();
    const status = String(s.status || '').trim();
    const regNo = String(s.regNo || '').trim();

    if (course) coursesSet.add(course);
    if (batch) batchesSet.add(batch);
    if (caste) castesSet.add(caste);
    if (district) districtsSet.add(district);
    if (blood) bloodSet.add(blood);
    if (quota) quotaSet.add(quota);
    if (special) specialSet.add(special);

    if (status === 'Discontinued') {
      discontinuedStudents++;
    } else {
      if (Number(s.arrearsCount || 0) === 0) allClearCount++;
      else withArrearsCount++;
    }

    if (
      String(s.transferStatus || '').trim() ||
      String(s.readmissionOrderNo || '').trim() ||
      readmissionRegSet.has(regNo)
    ) {
      readmittedStudents++;
    }

    if (String(s.scholarship || '').toLowerCase() === 'yes') {
      scholarshipYesCount++;
    }
    const cgpa = Number(s.cgpa || 0);
    if (cgpa > 0) {
      cgpaSum += cgpa;
      cgpaCount++;
    }
  }

  const subjectStats = new Map<string, { failCount: number; totalCount: number }>();
  let failedResultPapers = 0;
  for (const rr of results) {
    const subj = rr.subject || rr.paperCode;
    if (!subj) continue;
    const cur = subjectStats.get(subj) || { failCount: 0, totalCount: 0 };
    cur.totalCount++;
    if (rr.status !== 'Pass') {
      cur.failCount++;
      failedResultPapers++;
    }
    subjectStats.set(subj, cur);
  }

  const topFailedSubjects = Array.from(subjectStats.entries())
    .map(([subject, st]) => ({ subject, failCount: st.failCount, totalCount: st.totalCount }))
    .filter((s) => s.failCount > 0)
    .sort((a, b) => b.failCount - a.failCount)
    .slice(0, 12);

  const profile: FullDatabaseProfile = {
    totalStudents: students.length,
    activeStudents: students.length - discontinuedStudents,
    discontinuedStudents,
    readmittedStudents,
    totalResults: results.length,
    failedResultPapers,
    totalReadmissionHistory: histRows.length,
    totalExamSchedules: examCount,
    avgCgpa: cgpaCount > 0 ? cgpaSum / cgpaCount : 0,
    allClearCount,
    withArrearsCount,
    scholarshipYesCount,
    courses: Array.from(coursesSet).sort(),
    batches: Array.from(batchesSet).sort((a, b) => b.localeCompare(a)),
    castes: Array.from(castesSet).sort(),
    districts: Array.from(districtsSet).sort(),
    bloodGroups: Array.from(bloodSet).sort(),
    admissionCategories: Array.from(quotaSet).sort(),
    specialCategories: Array.from(specialSet).sort(),
    subjects: Array.from(subjectStats.keys()).sort().slice(0, 80),
    topFailedSubjects,
    learnedMemoryCount,
  };

  const dataset: LoadedDatabaseDataset = { students, results, readmissionRegSet, examCount, profile };
  cachedDataset = { data: dataset, ts: Date.now() };
  cachedProfile = { data: profile, ts: Date.now() };
  return dataset;
}

/**
 * Matches any batch representation ("2025-28", "2025–28", "2025-2028", "2025")
 * against actual batch strings stored in SQLite (which typically use en-dash "2025–28").
 */
export function resolveBatchAgainstDb(
  rawBatch: string | null | undefined,
  availableBatches: string[],
  courseHint?: string | null,
): string | null {
  const s = String(rawBatch || '').trim();
  if (!s) return null;

  // Exact match
  const exact = availableBatches.find((b) => b.toLowerCase() === s.toLowerCase());
  if (exact) return exact;

  // Normalize dashes & 4-digit end year (e.g. "2025-2028" or "2025-28" -> start 2025, end2 28)
  const rangeMatch = /(20\d{2})\s*[-–—/]\s*(?:20)?(\d{2})/.exec(s);
  if (rangeMatch) {
    const startYr = rangeMatch[1];
    const endTwo = rangeMatch[2];
    const found = availableBatches.find((b) => {
      const bm = /(20\d{2})\s*[-–—/]\s*(?:20)?(\d{2})/.exec(b);
      return bm && bm[1] === startYr && bm[2] === endTwo;
    });
    if (found) return found;
    return `${startYr}–${endTwo}`;
  }

  // Single start year like "2025"
  const yrMatch = /\b(20\d{2})\b/.exec(s);
  if (yrMatch) {
    const yr = Number(yrMatch[1]);
    const candidates = availableBatches.filter((b) => b.startsWith(`${yr}`));
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      const expectedSpan =
        courseHint === 'B.A. LL.B. (5-Year)' ? 5 : courseHint === 'LL.B. (3-Year)' ? 3 : null;
      if (expectedSpan) {
        const endTwo = String((yr + expectedSpan) % 100).padStart(2, '0');
        const bySpan = candidates.find((b) => b.endsWith(endTwo));
        if (bySpan) return bySpan;
      }
      return candidates[0];
    }
  }
  return null;
}

/**
 * Rich, typo-tolerant deterministic natural-language query parser.
 * Understands arbitrary English phrasing, strict (> / <) vs inclusive (>= / <=) numeric rules,
 * live DB districts/batches/subjects, and aggregation/comparison questions.
 */
export function parseUniversalQueryOffline(
  query: string,
  profile: FullDatabaseProfile,
): UniversalStudentFilter {
  const q = String(query || '').trim();
  const low = q
    .toLowerCase()
    // Normalize common typos & punctuation
    .replace(/\bcatogor(?:y|ies)|catagor(?:y|ies)|categary\b/g, 'category')
    .replace(/\barrear\b/g, 'arrears')
    .replace(/\bback\s*logs?\b/g, 'backlogs')
    .replace(/\bc\.?g\.?p\.?a\.?\b/g, 'cgpa')
    .replace(/\bgreator\b|\bgrater\b/g, 'greater')
    .replace(/\blessthan\b/g, 'less than')
    .replace(/\bgreaterthan\b/g, 'greater than')
    .replace(/\bmorethan\b/g, 'more than');

  const out: UniversalStudentFilter = {
    intent: 'list',
    groupBy: null,
    limit: 500,
  };

  // 1. Intent & Group-By Detection
  const isCompare = /\b(compare|comparison|versus|\bvs\.?\b)\b/i.test(low);
  const isCountOnly = /\b(how\s+many|total\s+(?:number\s+of|count)|count\s+of)\b/i.test(low);
  const isAggregate =
    /\b(average|avg|breakdown|distribution|summary|stats|statistics|group(?:ed)?\s+by|wise|per\s+(?:batch|course|caste|district|gender|quota|subject)|which\s+(?:batch|course|caste|subject|district)|highest\s+pass|most\s+fail|most\s+backlogs?)\b/i.test(
      low,
    );

  if (isCompare) out.intent = 'compare';
  else if (isAggregate) out.intent = 'aggregate';
  else if (isCountOnly) out.intent = 'count';

  // Detect groupBy dimension for aggregate/compare queries
  if (/\b(by\s+caste|caste[\s-]*wise|each\s+caste|per\s+caste|category[\s-]*wise)\b/i.test(low)) {
    out.groupBy = 'caste';
    out.intent = 'aggregate';
  } else if (/\b(by\s+batch|batch[\s-]*wise|each\s+batch|per\s+batch|which\s+batch)\b/i.test(low)) {
    out.groupBy = 'batch';
    out.intent = 'aggregate';
  } else if (/\b(by\s+course|course[\s-]*wise|each\s+course|per\s+course|compare\s+.*ll\.?b)\b/i.test(low)) {
    out.groupBy = 'course';
    out.intent = isCompare ? 'compare' : 'aggregate';
  } else if (/\b(by\s+district|district[\s-]*wise|each\s+district|per\s+district)\b/i.test(low)) {
    out.groupBy = 'district';
    out.intent = 'aggregate';
  } else if (/\b(by\s+gender|gender[\s-]*wise|male\s+vs\.?\s+female|boys\s+vs\.?\s+girls)\b/i.test(low)) {
    out.groupBy = 'gender';
    out.intent = isCompare ? 'compare' : 'aggregate';
  } else if (/\b(by\s+quota|quota[\s-]*wise|admission\s+category[\s-]*wise)\b/i.test(low)) {
    out.groupBy = 'admissionCategory';
    out.intent = 'aggregate';
  } else if (/\b(by\s+status|status[\s-]*wise)\b/i.test(low)) {
    out.groupBy = 'status';
    out.intent = 'aggregate';
  } else if (/\b(by\s+class|class[\s-]*wise|division[\s-]*wise)\b/i.test(low)) {
    out.groupBy = 'studentClass';
    out.intent = 'aggregate';
  } else if (/\b(by\s+blood|blood\s*group[\s-]*wise)\b/i.test(low)) {
    out.groupBy = 'bloodGroup';
    out.intent = 'aggregate';
  } else if (
    /\b(by\s+subject|subject[\s-]*wise|which\s+subject|most\s+fail(?:ed|ures)?\s*(?:subject|paper)|hardest\s+subject|toughest\s+subject)\b/i.test(
      low,
    )
  ) {
    out.groupBy = 'subject';
    out.intent = 'aggregate';
  }

  // 2. Course
  if (!isCompare) {
    if (/\b(b\.?\s*a\.?\s*ll\.?\s*b|ballb|5[\s-]*yr|5[\s-]*year|five[\s-]*year)\b/i.test(low)) {
      out.course = 'B.A. LL.B. (5-Year)';
    } else if (/\b(ll\.?\s*b|llb|3[\s-]*yr|3[\s-]*year|three[\s-]*year)\b/i.test(low)) {
      out.course = 'LL.B. (3-Year)';
    }
  }

  // 3. Batch (supports "2025-28", "2025–28", "2025-2028", "2025 batch")
  const explicitSpan = /\b(20\d{2}\s*[-–—/]\s*(?:20)?\d{2})\b/.exec(q);
  if (explicitSpan) {
    out.batch = resolveBatchAgainstDb(explicitSpan[1], profile.batches, out.course);
  } else {
    const yearContext = /\b(20[1-3]\d)\s*(?:batch|cohort|admitted|entry|passout|students)?\b/i.exec(q);
    if (yearContext && !/\b(?:dob|born|birth)\b/i.test(low)) {
      out.batch = resolveBatchAgainstDb(yearContext[1], profile.batches, out.course);
    }
  }

  // 4. Gender
  if (!/\bmale\s+vs\.?\s+female|boys\s+vs\.?\s+girls\b/i.test(low)) {
    if (/\b(female|females|girls|girl|women|woman|ladies)\b/i.test(low)) out.gender = 'Female';
    else if (/\b(male|males|boys|boy|men|man)\b/i.test(low)) out.gender = 'Male';
  }

  // 5. Status & Readmission / Transfer
  if (/\bdiscontinued\b/i.test(low)) out.status = 'Discontinued';
  else if (/\bprovisional\b/i.test(low)) out.status = 'Provisional';
  else if (/\bfinal\b/i.test(low) && !/\bfinal\s+year\b/i.test(low)) out.status = 'Final';

  if (/\btransfer(?:red)?\s+in\b/i.test(low)) {
    out.transferStatus = 'Transferred In';
    out.readmittedOnly = true;
  } else if (/\btransfer(?:red)?\s+out\b/i.test(low)) {
    out.transferStatus = 'Transferred Out';
    out.readmittedOnly = true;
  } else if (/\b(readmitted|readmission|re[\s-]*admitted|break\s+of\s+study)\b/i.test(low)) {
    out.readmittedOnly = true;
  }

  // 6. Scholarship
  if (/\b(not\s+eligible\s+for\s+scholarship|no\s+scholarship|without\s+scholarship|non[\s-]*scholarship)\b/i.test(low)) {
    out.scholarship = 'No';
  } else if (/\b(scholarship|jvd|vidya\s+deevena|fee\s+reimbursement)\b/i.test(low)) {
    out.scholarship = 'Yes';
  }

  // 7. Admission Quota
  if (/\bconvener\b/i.test(low)) out.admissionCategory = 'Convener';
  else if (/\bmanagement\b/i.test(low)) out.admissionCategory = 'Management';
  else if (/\bspot\b/i.test(low)) out.admissionCategory = 'Spot';

  // 8. Caste (including typos & spaced forms like "bc a", "bca", "oc category", "open category")
  const bcCompact = /\bbc[\s-]*([a-e])\b/i.exec(low);
  if (bcCompact) {
    out.caste = `BC-${bcCompact[1].toUpperCase()}`;
  } else if (/\b(oc|open\s+category|general\s+category)\b/i.test(low)) {
    out.caste = 'OC';
  } else {
    const casteMatch = /\b(sc|st|ebc|kapu|minority|obc)\b/i.exec(low);
    if (casteMatch) out.caste = casteMatch[1].toUpperCase();
  }

  // 9. Special Category
  const specialMatch = /\b(cap|ph|ews|ncc|sports)\b/i.exec(low);
  if (specialMatch) out.specialCategory = specialMatch[1].toUpperCase();

  // 10. Student Class
  if (/\bdistinction\b/i.test(low)) out.studentClass = 'Distinction';
  else if (/\bfirst\s+class\b/i.test(low)) out.studentClass = 'First Class';
  else if (/\bsecond\s+class\b/i.test(low)) out.studentClass = 'Second Class';

  // 11. District (dynamically match any district present in the actual database!)
  for (const dist of profile.districts) {
    if (dist.length < 3) continue;
    const escaped = dist.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${escaped}\\b`, 'i').test(low)) {
      out.district = dist;
      break;
    }
  }

  // 12. Blood Group
  const bloodMatch = /\b(AB|A|B|O)\s*([+-]|pos(?:itive)?|neg(?:ative)?)\b/i.exec(q);
  if (bloodMatch && /\b(blood|group|donor|positive|negative|[+-])\b/i.test(q)) {
    const grp = bloodMatch[1].toUpperCase();
    const sign = bloodMatch[2].startsWith('-') || bloodMatch[2].toLowerCase().startsWith('neg') ? '-' : '+';
    out.bloodGroup = `${grp}${sign}`;
  }

  // 13. Birthday month
  if (/\b(birth(?:day|days)?|born|dob)\b/i.test(low)) {
    for (const [mName, mNum] of Object.entries(MONTH_MAP)) {
      if (new RegExp(`\\b${mName}\\b`, 'i').test(low)) {
        out.dobMonth = mNum;
        break;
      }
    }
  }

  // 14. Failed subject lookup (match against real subjects stored in SQLite results)
  if (/\b(fail(?:ed)?|arrear|arrears|backlog|backlogs|pending)\b/i.test(low)) {
    for (const subj of profile.subjects) {
      if (subj.length < 5) continue;
      if (low.includes(subj.toLowerCase())) {
        out.failedSubject = subj;
        break;
      }
    }
  }

  // 15. Arrears constraints (comprehensive phrasing)
  if (
    /\b(0|zero|no|nil|without)\s+(?:pending\s+)?(?:arrears|backlogs?)\b|\b(?:arrears|backlogs?)\s*(?:=|is|are|:)?\s*(?:0|zero|nil|none)\b|\ball[\s-]*clear\b/i.test(
      low,
    )
  ) {
    out.maxArrears = 0;
  } else {
    const exactArrears =
      /(?:exactly|only|=)\s*(\d+)\s*(?:arrears|backlogs?)|\b(?:arrears|backlogs?)\s*(?:=|is|of)\s*(\d+)\b/i.exec(
        low,
      );
    const moreArrears =
      /(?:greater\s+than|more\s+than|above|over|>)\s*(\d+)\s*(?:arrears|backlogs?)|\b(?:arrears|backlogs?)\s*(?:greater\s+than|more\s+than|above|over|>)\s*(\d+)\b/i.exec(
        low,
      );
    const atLeastArrears =
      /(?:>=|at\s+least|min(?:imum)?)\s*(\d+)\s*(?:arrears|backlogs?)|\b(?:arrears|backlogs?)\s*(?:>=|at\s+least|min(?:imum)?)\s*(\d+)\b/i.exec(
        low,
      );
    const lessArrears =
      /(?:less\s+than|below|under|<)\s*(\d+)\s*(?:arrears|backlogs?)|\b(?:arrears|backlogs?)\s*(?:less\s+than|below|under|<)\s*(\d+)\b/i.exec(
        low,
      );

    if (exactArrears) {
      const v = Number(exactArrears[1] ?? exactArrears[2]);
      out.minArrears = v;
      out.maxArrears = v;
    } else if (moreArrears) {
      const v = Number(moreArrears[1] ?? moreArrears[2]);
      out.minArrears = v + 1;
    } else if (atLeastArrears) {
      out.minArrears = Number(atLeastArrears[1] ?? atLeastArrears[2]);
    } else if (lessArrears) {
      const v = Number(lessArrears[1] ?? lessArrears[2]);
      out.maxArrears = Math.max(0, v - 1);
    } else if (/\b(with\s+arrears|pending\s+arrears|having\s+arrears|having\s+backlogs?|with\s+backlogs?|backlog\s+students|arrear\s+students|failed\s+students)\b/i.test(low)) {
      out.minArrears = 1;
    }
  }

  // 16. CGPA constraints — handles EVERY natural English phrasing AND strict (>) vs inclusive (>=)!
  const cgpaBetween =
    /(?:cgpa\s*(?:between|from)\s*(\d(?:\.\d{1,2})?)\s*(?:and|to|-)\s*(\d(?:\.\d{1,2})?)|between\s*(\d(?:\.\d{1,2})?)\s*(?:and|to|-)\s*(\d(?:\.\d{1,2})?)\s*cgpa)/i.exec(
      low,
    );
  if (cgpaBetween) {
    const a = Number(cgpaBetween[1] ?? cgpaBetween[3]);
    const b = Number(cgpaBetween[2] ?? cgpaBetween[4]);
    if (a >= 0 && a <= 10 && b >= 0 && b <= 10) {
      out.minCgpa = Math.min(a, b);
      out.minCgpaExclusive = false;
      out.maxCgpa = Math.max(a, b);
      out.maxCgpaExclusive = false;
    }
  } else {
    // Inclusive lower bound: ">= 6 cgpa", "at least 6 cgpa", "6 and above cgpa", "6+ cgpa", "cgpa >= 6", "min 6 cgpa"
    const cgpaGte =
      /(?:cgpa\s*(?:>=|at\s+least|min(?:imum)?|from)\s*(\d(?:\.\d{1,2})?)|(?:>=|at\s+least|min(?:imum)?)\s*(\d(?:\.\d{1,2})?)\s*cgpa|\b(\d(?:\.\d{1,2})?)\s*(?:\+|and\s+above|or\s+more|or\s+higher)\s*cgpa|\bcgpa\s*(\d(?:\.\d{1,2})?)\s*(?:\+|and\s+above|or\s+more))/i.exec(
        low,
      );
    // Strict lower bound: "greater than 6 cgpa", "more than 6 cgpa", "above 6 cgpa", "over 6 cgpa", "> 6 cgpa", "cgpa > 6", "cgpa greater than 6"
    const cgpaGt =
      /(?:cgpa\s*(?:>|greater\s+than|more\s+than|above|over|higher\s+than|gt)\s*(\d(?:\.\d{1,2})?)|(?:>|greater\s+than|more\s+than|above|over|higher\s+than|gt)\s*(\d(?:\.\d{1,2})?)\s*cgpa)/i.exec(
        low,
      );
    // Inclusive upper bound: "<= 6 cgpa", "at most 6 cgpa", "up to 6 cgpa", "cgpa <= 6"
    const cgpaLte =
      /(?:cgpa\s*(?:<=|at\s+most|max(?:imum)?|up\s*to)\s*(\d(?:\.\d{1,2})?)|(?:<=|at\s+most|max(?:imum)?|up\s*to)\s*(\d(?:\.\d{1,2})?)\s*cgpa)/i.exec(
        low,
      );
    // Strict upper bound: "less than 6 cgpa", "below 6 cgpa", "under 6 cgpa", "< 6 cgpa", "cgpa < 6"
    const cgpaLt =
      /(?:cgpa\s*(?:<|less\s+than|below|under|lower\s+than|lt)\s*(\d(?:\.\d{1,2})?)|(?:<|less\s+than|below|under|lower\s+than|lt)\s*(\d(?:\.\d{1,2})?)\s*cgpa)/i.exec(
        low,
      );

    if (cgpaGte) {
      const v = Number(cgpaGte[1] ?? cgpaGte[2] ?? cgpaGte[3] ?? cgpaGte[4]);
      if (v >= 0 && v <= 10) {
        out.minCgpa = v;
        out.minCgpaExclusive = false;
      }
    } else if (cgpaGt) {
      const v = Number(cgpaGt[1] ?? cgpaGt[2]);
      if (v >= 0 && v <= 10) {
        out.minCgpa = v;
        out.minCgpaExclusive = true;
      }
    }

    if (cgpaLte) {
      const v = Number(cgpaLte[1] ?? cgpaLte[2]);
      if (v >= 0 && v <= 10) {
        out.maxCgpa = v;
        out.maxCgpaExclusive = false;
      }
    } else if (cgpaLt) {
      const v = Number(cgpaLt[1] ?? cgpaLt[2]);
      if (v >= 0 && v <= 10) {
        out.maxCgpa = v;
        out.maxCgpaExclusive = true;
      }
    }
  }

  // 17. Percentage constraints (e.g. "above 70%", "percentage > 65", "more than 60 percent")
  const pctMin =
    /(?:percentage\s*(?:>=|>|above|greater\s+than|more\s+than|over|at\s+least)\s*(\d{1,3}(?:\.\d{1,2})?)|(?:>=|>|above|greater\s+than|more\s+than|over|at\s+least)\s*(\d{1,3}(?:\.\d{1,2})?)\s*(?:%|percent(?:age)?))/i.exec(
      low,
    );
  if (pctMin) {
    const v = Number(pctMin[1] ?? pctMin[2]);
    if (v > 0 && v <= 100) out.minPercentage = v;
  }
  const pctMax =
    /(?:percentage\s*(?:<=|<|below|less\s+than|under)\s*(\d{1,3}(?:\.\d{1,2})?)|(?:<=|<|below|less\s+than|under)\s*(\d{1,3}(?:\.\d{1,2})?)\s*(?:%|percent(?:age)?))/i.exec(
      low,
    );
  if (pctMax) {
    const v = Number(pctMax[1] ?? pctMax[2]);
    if (v > 0 && v <= 100) out.maxPercentage = v;
  }

  // 18. Top N / Sorting
  const topMatch = /\b(?:top|first|best)\s+(\d{1,3})\b/i.exec(low);
  if (topMatch) {
    out.sortBy = 'cgpa_desc';
    out.limit = Math.max(1, Math.min(200, Number(topMatch[1])));
  } else if (/\b(highest|best|topper|toppers|rank|merit|desc(?:ending)?)\b/i.test(low)) {
    out.sortBy = 'cgpa_desc';
  } else if (/\b(lowest\s+cgpa|weakest|bottom)\b/i.test(low)) {
    out.sortBy = 'cgpa_asc';
  } else if (/\b(most\s+arrears|highest\s+arrears)\b/i.test(low)) {
    out.sortBy = 'arrears_desc';
  } else if (/\b(alphabetical|by\s+name|name\s+order)\b/i.test(low)) {
    out.sortBy = 'name_asc';
  } else if (out.minCgpa !== null && out.minCgpa !== undefined) {
    out.sortBy = 'cgpa_desc';
  }

  // 19. Explicit register number
  const regMatch = /\b(\d{8,14})\b/.exec(q);
  if (regMatch) out.searchText = regMatch[1];

  return out;
}

/* ─────────────────── Persistent Local AI Learning Memory ─────────────────── */

export function listAiLearningMemories(limit = 150): AiLearningMemoryRecord[] {
  const safeLimit = Math.max(1, Math.min(300, Number(limit) || 150));
  const rows = db
    .prepare(
      `SELECT id, kind, question_pattern, normalized_key, filters_json, rule_note, use_count, created_by, created_at, updated_at
       FROM ai_learning_memory
       ORDER BY use_count DESC, updated_at DESC
       LIMIT ?`,
    )
    .all(safeLimit) as unknown as Array<Record<string, unknown>>;

  return rows.map((r) => {
    let filters: UniversalStudentFilter = {};
    try {
      filters = JSON.parse(String(r.filters_json || '{}')) as UniversalStudentFilter;
    } catch {
      filters = {};
    }
    return {
      id: String(r.id || ''),
      kind: (String(r.kind || 'query_example') as AiLearningMemoryRecord['kind']),
      questionPattern: String(r.question_pattern || ''),
      normalizedKey: String(r.normalized_key || ''),
      filters,
      ruleNote: String(r.rule_note || ''),
      useCount: Number(r.use_count) || 1,
      createdBy: String(r.created_by || ''),
      createdAt: String(r.created_at || ''),
      updatedAt: String(r.updated_at || ''),
    };
  });
}

export function saveAiLearningMemory(input: {
  kind: 'query_example' | 'term_rule' | 'insight_note';
  questionPattern: string;
  filters: UniversalStudentFilter;
  ruleNote?: string;
  actorUsername: string;
}): AiLearningMemoryRecord {
  const kind = ['query_example', 'term_rule', 'insight_note'].includes(input.kind)
    ? input.kind
    : 'query_example';
  const questionPattern = String(input.questionPattern || '').trim().slice(0, 300);
  if (!questionPattern) {
    throw new Error('Question pattern or college term is required.');
  }
  const normalizedKey = normalizeMemoryKey(questionPattern);
  if (!normalizedKey) {
    throw new Error('Provide a valid phrase or keyword to learn.');
  }

  const now = new Date().toISOString();
  const id = `aimem_${crypto.randomBytes(6).toString('hex')}`;
  const filtersJson = JSON.stringify(input.filters || {});
  const ruleNote = String(input.ruleNote || '').trim().slice(0, 300);
  const actor = String(input.actorUsername || 'admin').slice(0, 64);

  db.prepare(
    `INSERT INTO ai_learning_memory (
      id, kind, question_pattern, normalized_key, filters_json, rule_note, use_count, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    ON CONFLICT(kind, normalized_key) DO UPDATE SET
      question_pattern = excluded.question_pattern,
      filters_json = excluded.filters_json,
      rule_note = CASE WHEN excluded.rule_note != '' THEN excluded.rule_note ELSE ai_learning_memory.rule_note END,
      use_count = ai_learning_memory.use_count + 1,
      updated_at = excluded.updated_at`,
  ).run(id, kind, questionPattern, normalizedKey, filtersJson, ruleNote, actor, now, now);

  const row = db
    .prepare(
      `SELECT id, kind, question_pattern, normalized_key, filters_json, rule_note, use_count, created_by, created_at, updated_at
       FROM ai_learning_memory WHERE kind = ? AND normalized_key = ? LIMIT 1`,
    )
    .get(kind, normalizedKey) as unknown as Record<string, unknown>;

  return {
    id: String(row.id || id),
    kind: (String(row.kind || kind) as AiLearningMemoryRecord['kind']),
    questionPattern: String(row.question_pattern || questionPattern),
    normalizedKey: String(row.normalized_key || normalizedKey),
    filters: input.filters || {},
    ruleNote: String(row.rule_note || ruleNote),
    useCount: Number(row.use_count) || 1,
    createdBy: String(row.created_by || actor),
    createdAt: String(row.created_at || now),
    updatedAt: String(row.updated_at || now),
  };
}

export function deleteAiLearningMemory(id: string): boolean {
  const cleanId = String(id || '').trim();
  if (!cleanId) return false;
  const info = db.prepare('DELETE FROM ai_learning_memory WHERE id = ?').run(cleanId);
  return Number(info.changes) > 0;
}

function tokenJaccard(a: string, b: string): number {
  const toSet = (s: string) =>
    new Set(
      normalizeMemoryKey(s)
        .split(/\s+/)
        .filter((w) => w.length >= 2),
    );
  const sa = toSet(a);
  const sb = toSet(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) {
    if (sb.has(w)) inter++;
  }
  return inter / (sa.size + sb.size - inter);
}

/**
 * Retrieves relevant learned rules & verified past Q&A examples from SQLite
 * to guide BOTH the offline engine and local Ollama (few-shot in-context learning).
 */
export function retrieveAndApplyMemories(
  query: string,
  baseFilter: UniversalStudentFilter,
): {
  filterWithMemories: UniversalStudentFilter;
  exactMemoryHit: AiLearningMemoryRecord | null;
  matchedTermRules: AiLearningMemoryRecord[];
  fewShotExamples: AiLearningMemoryRecord[];
} {
  const allMemories = listAiLearningMemories(200);
  if (allMemories.length === 0) {
    return {
      filterWithMemories: baseFilter,
      exactMemoryHit: null,
      matchedTermRules: [],
      fewShotExamples: [],
    };
  }

  const normQ = normalizeMemoryKey(query);
  const merged: UniversalStudentFilter = { ...baseFilter };
  let exactMemoryHit: AiLearningMemoryRecord | null = null;
  const matchedTermRules: AiLearningMemoryRecord[] = [];

  // 1. Apply any learned custom college term rules whose keyword appears inside the question
  for (const m of allMemories) {
    if (m.kind === 'term_rule' && m.normalizedKey.length >= 2 && normQ.includes(m.normalizedKey)) {
      matchedTermRules.push(m);
      for (const [k, v] of Object.entries(m.filters || {})) {
        if (v !== null && v !== undefined && v !== '') {
          (merged as Record<string, unknown>)[k] = v;
        }
      }
    }
  }

  // 2. Check for exact or near-exact verified query memory hit
  const scoredExamples = allMemories
    .filter((m) => m.kind === 'query_example')
    .map((m) => ({
      memory: m,
      score: m.normalizedKey === normQ ? 1 : tokenJaccard(normQ, m.normalizedKey),
    }))
    .sort((a, b) => b.score - a.score);

  if (scoredExamples.length > 0 && scoredExamples[0].score >= 0.92) {
    exactMemoryHit = scoredExamples[0].memory;
    for (const [k, v] of Object.entries(exactMemoryHit.filters || {})) {
      if (v !== null && v !== undefined && v !== '') {
        (merged as Record<string, unknown>)[k] = v;
      }
    }
  }

  const fewShotExamples = scoredExamples
    .filter((s) => s.score >= 0.2)
    .slice(0, 5)
    .map((s) => s.memory);

  return {
    filterWithMemories: merged,
    exactMemoryHit,
    matchedTermRules,
    fewShotExamples,
  };
}

/* ─────────────────── Deterministic Query & Aggregation Executor ─────────────────── */

export interface UniversalQueryExecutionResult {
  intent: QueryIntent;
  groupBy: GroupByDimension | null;
  totalMatched: number;
  matchedStats: {
    avgCgpa: number;
    highestCgpa: number;
    lowestCgpa: number;
    allClearCount: number;
    withArrearsCount: number;
    femaleCount: number;
    maleCount: number;
    scholarshipCount: number;
  };
  breakdown: BreakdownRow[];
  students: Array<{
    id: string;
    regNo: string;
    fullName: string;
    course: string;
    batch: string;
    gender: string;
    status: string;
    cgpa: number;
    percentage: number;
    studentClass: string;
    arrearsCount: number;
    scholarship: string;
    caste: string;
    specialCategory: string;
    admissionCategory: string;
    district: string;
    bloodGroup: string;
    transferStatus: string;
  }>;
  deterministicAnswer: string;
}

export function executeUniversalStudentQuery(
  dataset: LoadedDatabaseDataset,
  f: UniversalStudentFilter,
): UniversalQueryExecutionResult {
  const { students: allStudents, results, readmissionRegSet } = dataset;

  // Build failed-subject student lookup if filtering by a failed subject
  let failedSubjectRegSet: Set<string> | null = null;
  if (f.failedSubject) {
    const needle = f.failedSubject.toLowerCase();
    failedSubjectRegSet = new Set<string>();
    for (const r of results) {
      if (
        r.status !== 'Pass' &&
        (r.subject.toLowerCase().includes(needle) || r.paperCode.toLowerCase().includes(needle))
      ) {
        failedSubjectRegSet.add(r.regNo);
      }
    }
  }

  const matched = allStudents.filter((s) => {
    if (f.course && String(s.course || '') !== f.course) return false;
    if (f.batch) {
      const resolved = resolveBatchAgainstDb(f.batch, dataset.profile.batches, f.course);
      if (resolved && String(s.batch || '') !== resolved) return false;
    }
    if (f.gender && String(s.gender || '').toLowerCase() !== f.gender.toLowerCase()) return false;
    if (f.status && String(s.status || '') !== f.status) return false;
    if (f.scholarship && String(s.scholarship || '').toLowerCase() !== f.scholarship.toLowerCase()) {
      return false;
    }
    if (
      f.admissionCategory &&
      !String(s.admissionCategory || '').toLowerCase().includes(f.admissionCategory.toLowerCase())
    ) {
      return false;
    }
    if (f.caste) {
      const wantCaste = f.caste.trim().toUpperCase();
      const stuCaste = String(s.caste || '').trim().toUpperCase();
      if (wantCaste === 'BC') {
        if (!stuCaste.startsWith('BC')) return false;
      } else if (stuCaste !== wantCaste) {
        return false;
      }
    }
    if (
      f.specialCategory &&
      !String(s.specialCategory || '').toLowerCase().includes(f.specialCategory.toLowerCase())
    ) {
      return false;
    }
    if (f.studentClass && String(s.studentClass || '') !== f.studentClass) return false;
    if (
      f.district &&
      !String(s.district || '').toLowerCase().includes(f.district.toLowerCase())
    ) {
      return false;
    }
    if (
      f.bloodGroup &&
      String(s.bloodGroup || '').trim().toUpperCase() !== f.bloodGroup.trim().toUpperCase()
    ) {
      return false;
    }
    if (f.readmittedOnly) {
      const isReadm =
        Boolean(String(s.transferStatus || '').trim()) ||
        Boolean(String(s.readmissionOrderNo || '').trim()) ||
        readmissionRegSet.has(String(s.regNo || '').trim());
      if (!isReadm) return false;
    }
    if (f.transferStatus && String(s.transferStatus || '') !== f.transferStatus) return false;
    if (f.dobMonth && Number(s.dobMonth || 0) !== f.dobMonth) return false;
    if (failedSubjectRegSet && !failedSubjectRegSet.has(String(s.regNo || '').trim())) return false;

    const cgpa = Number(s.cgpa || 0);
    if (f.minCgpa !== null && f.minCgpa !== undefined) {
      if (f.minCgpaExclusive) {
        if (!(cgpa > f.minCgpa)) return false;
      } else {
        if (!(cgpa >= f.minCgpa)) return false;
      }
    }
    if (f.maxCgpa !== null && f.maxCgpa !== undefined) {
      if (cgpa === 0) return false;
      if (f.maxCgpaExclusive) {
        if (!(cgpa < f.maxCgpa)) return false;
      } else {
        if (!(cgpa <= f.maxCgpa)) return false;
      }
    }

    const pct = Number(s.percentage || 0);
    if (f.minPercentage !== null && f.minPercentage !== undefined && pct < f.minPercentage) {
      return false;
    }
    if (f.maxPercentage !== null && f.maxPercentage !== undefined && (pct === 0 || pct > f.maxPercentage)) {
      return false;
    }

    const arrears = Number(s.arrearsCount || 0);
    if (f.minArrears !== null && f.minArrears !== undefined && arrears < f.minArrears) return false;
    if (f.maxArrears !== null && f.maxArrears !== undefined && arrears > f.maxArrears) return false;

    if (f.searchText) {
      const q = f.searchText.toLowerCase();
      const hay = [
        s.regNo,
        s.fullName,
        s.fatherName,
        s.mobile,
        s.email,
        s.district,
        s.villageTown,
      ]
        .map((v) => String(v || ''))
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  // Sort matched students
  const sortBy = f.sortBy || (f.minCgpa !== null && f.minCgpa !== undefined ? 'cgpa_desc' : 'regNo_asc');
  matched.sort((a, b) => {
    if (sortBy === 'cgpa_desc') return Number(b.cgpa || 0) - Number(a.cgpa || 0);
    if (sortBy === 'cgpa_asc') return Number(a.cgpa || 0) - Number(b.cgpa || 0);
    if (sortBy === 'percentage_desc') return Number(b.percentage || 0) - Number(a.percentage || 0);
    if (sortBy === 'arrears_desc') return Number(b.arrearsCount || 0) - Number(a.arrearsCount || 0);
    if (sortBy === 'name_asc') return String(a.fullName || '').localeCompare(String(b.fullName || ''));
    return String(a.regNo || '').localeCompare(String(b.regNo || ''), undefined, { numeric: true });
  });

  // Compute exact stats over matched set
  let cgpaSum = 0;
  let cgpaN = 0;
  let highestCgpa = 0;
  let lowestCgpa = 10;
  let allClearCount = 0;
  let withArrearsCount = 0;
  let femaleCount = 0;
  let maleCount = 0;
  let scholarshipCount = 0;

  for (const s of matched) {
    const c = Number(s.cgpa || 0);
    if (c > 0) {
      cgpaSum += c;
      cgpaN++;
      if (c > highestCgpa) highestCgpa = c;
      if (c < lowestCgpa) lowestCgpa = c;
    }
    if (Number(s.arrearsCount || 0) === 0) allClearCount++;
    else withArrearsCount++;
    const g = String(s.gender || '').toLowerCase();
    if (g === 'female') femaleCount++;
    else if (g === 'male') maleCount++;
    if (String(s.scholarship || '').toLowerCase() === 'yes') scholarshipCount++;
  }

  const matchedStats = {
    avgCgpa: cgpaN > 0 ? cgpaSum / cgpaN : 0,
    highestCgpa: cgpaN > 0 ? highestCgpa : 0,
    lowestCgpa: cgpaN > 0 ? lowestCgpa : 0,
    allClearCount,
    withArrearsCount,
    femaleCount,
    maleCount,
    scholarshipCount,
  };

  // Compute grouped breakdown if requested (or when intent is aggregate/compare)
  const intent: QueryIntent = f.intent || 'list';
  const groupBy: GroupByDimension | null =
    f.groupBy || (intent === 'compare' ? 'course' : intent === 'aggregate' ? 'batch' : null);

  let breakdown: BreakdownRow[] = [];
  if (groupBy === 'subject') {
    const matchedRegSet = new Set(matched.map((s) => String(s.regNo || '')));
    const bySubj = new Map<string, { total: number; pass: number; fail: number }>();
    for (const r of results) {
      if (matchedRegSet.size > 0 && !matchedRegSet.has(r.regNo)) continue;
      const key = r.subject || r.paperCode || 'Unknown';
      const cur = bySubj.get(key) || { total: 0, pass: 0, fail: 0 };
      cur.total++;
      if (r.status === 'Pass') cur.pass++;
      else cur.fail++;
      bySubj.set(key, cur);
    }
    breakdown = Array.from(bySubj.entries())
      .map(([label, d]) => ({
        label,
        count: d.total,
        avgCgpa: 0,
        allClear: d.pass,
        withArrears: d.fail,
        extra: d.total > 0 ? `${((d.pass / d.total) * 100).toFixed(1)}% pass` : '0%',
      }))
      .sort((a, b) => b.withArrears - a.withArrears || b.count - a.count)
      .slice(0, 25);
  } else if (groupBy) {
    const groups = new Map<
      string,
      { count: number; cgpaSum: number; cgpaN: number; allClear: number; withArrears: number }
    >();
    for (const s of matched) {
      const rawVal = String((s as Record<string, unknown>)[groupBy] || '').trim() || 'Unspecified';
      const cur = groups.get(rawVal) || { count: 0, cgpaSum: 0, cgpaN: 0, allClear: 0, withArrears: 0 };
      cur.count++;
      const c = Number(s.cgpa || 0);
      if (c > 0) {
        cur.cgpaSum += c;
        cur.cgpaN++;
      }
      if (Number(s.arrearsCount || 0) === 0) cur.allClear++;
      else cur.withArrears++;
      groups.set(rawVal, cur);
    }
    breakdown = Array.from(groups.entries())
      .map(([label, d]) => ({
        label,
        count: d.count,
        avgCgpa: d.cgpaN > 0 ? d.cgpaSum / d.cgpaN : 0,
        allClear: d.allClear,
        withArrears: d.withArrears,
      }))
      .sort((a, b) => b.count - a.count);
  }

  // Deterministic plain-English answer strictly backed by verified SQLite figures
  let deterministicAnswer = '';
  if (matched.length === 0) {
    deterministicAnswer =
      'No students in the database matched all of these exact criteria. Try adjusting the CGPA threshold, caste, or batch filter.';
  } else if (groupBy === 'subject' && breakdown.length > 0) {
    const top = breakdown[0];
    deterministicAnswer = `Analyzed ${dataset.results.length} subject result records across ${matched.length} students. "${top.label}" currently has the highest number of non-pass entries (${top.withArrears} out of ${top.count} attempts, ${top.extra}).`;
  } else if (breakdown.length > 0) {
    const topGroups = breakdown
      .slice(0, 4)
      .map((b) => `${b.label}: ${b.count} (${b.avgCgpa > 0 ? `avg CGPA ${b.avgCgpa.toFixed(2)}` : 'no CGPA yet'})`)
      .join(' · ');
    deterministicAnswer = `Found ${matched.length} matching student${matched.length === 1 ? '' : 's'} (average CGPA ${matchedStats.avgCgpa.toFixed(2)}, ${matchedStats.allClearCount} all-clear, ${matchedStats.withArrearsCount} with arrears). Top groups — ${topGroups}.`;
  } else if (intent === 'count') {
    deterministicAnswer = `There ${matched.length === 1 ? 'is' : 'are'} ${matched.length} student${matched.length === 1 ? '' : 's'} matching your criteria (${matchedStats.femaleCount} female, ${matchedStats.maleCount} male; average CGPA ${matchedStats.avgCgpa.toFixed(2)}, highest ${matchedStats.highestCgpa.toFixed(2)}).`;
  } else {
    deterministicAnswer = `Found ${matched.length} student${matched.length === 1 ? '' : 's'} matching all criteria — average CGPA ${matchedStats.avgCgpa.toFixed(2)} (range ${matchedStats.lowestCgpa.toFixed(2)}–${matchedStats.highestCgpa.toFixed(2)}), ${matchedStats.allClearCount} with 0 arrears, ${matchedStats.scholarshipCount} scholarship-eligible.`;
  }

  const limit = Math.max(1, Math.min(500, Number(f.limit) || 500));
  return {
    intent,
    groupBy,
    totalMatched: matched.length,
    matchedStats,
    breakdown,
    students: matched.slice(0, limit).map((s) => ({
      id: String(s.id || ''),
      regNo: String(s.regNo || ''),
      fullName: String(s.fullName || ''),
      course: String(s.course || ''),
      batch: String(s.batch || ''),
      gender: String(s.gender || ''),
      status: String(s.status || ''),
      cgpa: Number(s.cgpa || 0),
      percentage: Number(s.percentage || 0),
      studentClass: String(s.studentClass || 'Not evaluated'),
      arrearsCount: Number(s.arrearsCount || 0),
      scholarship: String(s.scholarship || ''),
      caste: String(s.caste || ''),
      specialCategory: String(s.specialCategory || ''),
      admissionCategory: String(s.admissionCategory || ''),
      district: String(s.district || ''),
      bloodGroup: String(s.bloodGroup || ''),
      transferStatus: String(s.transferStatus || ''),
    })),
    deterministicAnswer,
  };
}
