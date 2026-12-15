/**
 * Academic-year, semester, continuing-batch cohort math, and AKNU CDC
 * Readmission / On-TC Admissions document normalization & student matching.
 *
 * Shared between server.ts and the React frontend so cohort rules are 100% consistent.
 */

import type { StudentRecord, StudentStatus } from '../types/academic';

export type ReadmissionDirection =
  | 'readmission_rgil'
  | 'transfer_in_rgil'
  | 'transfer_out_rgil'
  | 'other_college';

export interface ParsedAcademicYear {
  startYear: number;
  endYear: number;
  label: string; // e.g., "2025–26"
}

export interface ContinuingBatchResult {
  course: 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)';
  courseKey: 'LLB' | 'BALLB';
  courseSpan: 3 | 5;
  totalSemesters: 6 | 10;
  academicYear: string;
  academicYearStart: number;
  targetSemester: number;
  studyYear: number;
  oddSemester: number;
  evenSemester: number;
  continuingBatchStart: number;
  continuingBatchEnd: number;
  continuingBatch: string; // e.g., "2024–27"
}

export interface CohortScheduleRow {
  studyYear: number;
  yearRoman: string;
  oddSemester: number;
  evenSemester: number;
  oddRoman: string;
  evenRoman: string;
  batchStart: number;
  batchEnd: number;
  batchLabel: string;
}

export interface RawReadmissionRowInput {
  sNo?: string | number | null;
  studentName?: string | null;
  regNo?: string | null;
  prevCourse?: string | null;
  prevAcademicYear?: string | null;
  prevSemester?: string | number | null;
  prevCollege?: string | null;
  breakOfStudyYears?: string | null;
  targetCourse?: string | null;
  targetAcademicYear?: string | null;
  targetSemester?: string | number | null;
  targetCollege?: string | null;
  remarks?: string | null;
}

export interface ReadmissionValidationFlag {
  severity: 'error' | 'warning' | 'info';
  code:
    | 'DUPLICATE_IN_ORDER'
    | 'ALREADY_APPLIED'
    | 'UNMATCHED_STUDENT'
    | 'NAME_MISMATCH'
    | 'COURSE_MISMATCH'
    | 'PROGRESSION_CHECK'
    | 'MISSING_REQUIRED'
    | 'AUTO_CORRECTED'
    | 'OLLAMA_REFINED';
  field?: string;
  message: string;
}

export interface NormalizedReadmissionEntry {
  rowKey: string;
  sNo: string;
  studentName: string;
  regNo: string;
  course: 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)';
  courseKey: 'LLB' | 'BALLB';
  prevCourseRaw: string;
  prevAcademicYear: string;
  prevSemester: number | null;
  prevCollege: string;
  breakOfStudyYears: string;
  targetCourseRaw: string;
  targetAcademicYear: string;
  targetSemester: number | null;
  targetCollege: string;
  remarks: string;
  originalBatch: string;
  continuingBatch: string;
  studyYear: number | null;
  direction: ReadmissionDirection;
  hasBacklogNote: boolean;
  confidence?: 'high' | 'medium' | 'low';
  progressionSummary?: string;
  validationFlags?: ReadmissionValidationFlag[];
  appliedCorrections?: string[];
  matchedStudentId?: string | null;
  matchedStudentName?: string | null;
  matchedStudentBatch?: string | null;
  matchedStudentCourse?: string | null;
  matchedStudentStatus?: StudentStatus | null;
  serverMatchType?: StudentMatchType;
  duplicateHistoryOrderNo?: string | null;
}

export interface OrderVerificationResult {
  verified: boolean;
  isOriginalDocument: boolean;
  sha256: string;
  checks: string[];
  failureReason?: string;
}

export interface ReadmissionPipelineSummary {
  extractionMethod: string;
  ollamaStatus: 'used' | 'offline_fallback' | 'skipped_fast_mode' | 'not_needed';
  ollamaModel?: string;
  ollamaRefinedRows: number;
  correctionsApplied: number;
  duplicateOrderMatch?: { orderId: string; orderNo: string; createdAt: string } | null;
  flaggedRowCount: number;
  errorRowCount: number;
}

export interface ParsedReadmissionOrder {
  orderNo: string;
  orderDate: string;
  academicYear: string;
  subject: string;
  sourceFileName?: string;
  parserUsed: 'local-pdf' | 'local-ocr' | 'local-ollama' | 'spreadsheet' | 'manual' | 'gemini';
  warning?: string;
  verification?: OrderVerificationResult;
  pipelineSummary?: ReadmissionPipelineSummary;
  rawDocumentText?: string;
  entries: NormalizedReadmissionEntry[];
}

export type StudentMatchType = 'exact_reg' | 'fuzzy_reg' | 'name_match' | 'none';

export interface MatchedReadmissionResult {
  student: StudentRecord | null;
  matchType: StudentMatchType;
  confidenceNote: string;
  recommendedStatus: StudentStatus;
}

const ROMAN_SEMESTERS: [RegExp, number][] = [
  [/\bX\b|10(?:TH)?/i, 10],
  [/\bIX\b|9(?:TH)?/i, 9],
  [/\bVIII\b|8(?:TH)?/i, 8],
  [/\bVII\b|7(?:TH)?/i, 7],
  [/\bVI\b|6(?:TH)?/i, 6],
  [/\bIV\b|4(?:TH)?/i, 4],
  [/\bV\b|5(?:TH)?/i, 5],
  [/\bIII\b|3(?:RD)?/i, 3],
  [/\bII\b|2(?:ND)?/i, 2],
  [/\bI\b|1(?:ST)?/i, 1],
];

const ROMAN_LABELS = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

export function semesterToRoman(sem: number | null | undefined): string {
  if (!sem || sem < 1 || sem > 10) return '—';
  return ROMAN_LABELS[sem] || String(sem);
}

export function currentAcademicYearLabel(now = new Date()): string {
  // Indian university academic years begin mid-year (June/July)
  const start = now.getMonth() >= 5 ? now.getFullYear() : now.getFullYear() - 1;
  return `${start}–${String((start + 1) % 100).padStart(2, '0')}`;
}

export function parseAcademicYear(raw: string | null | undefined): ParsedAcademicYear | null {
  const s = String(raw || '')
    .trim()
    // Normalize common OCR digit confusions inside year tokens like "202s-26" or "2024-2s"
    .replace(/(\d{2,3})[sS](?=\s*[-–—/]|$|\b)/g, '$15')
    .replace(/([-–—/]\s*\d)[sS]\b/g, '$15')
    .replace(/([-–—/]\s*)[oO](\d)\b/g, '$10$2');
  if (!s) return null;
  // Matches "2025-26", "2025–26", "2025-2026", "2025 / 26"
  const range = /(\d{4})\s*[-–—/]\s*(\d{2,4})/.exec(s);
  if (range) {
    const startYear = Number(range[1]);
    if (startYear >= 2000 && startYear <= 2099) {
      const rawEnd = Number(range[2]);
      const endYear = range[2].length === 2 ? Math.floor(startYear / 100) * 100 + rawEnd : rawEnd;
      const safeEnd = endYear >= startYear && endYear <= startYear + 2 ? endYear : startYear + 1;
      return {
        startYear,
        endYear: safeEnd,
        label: `${startYear}–${String(safeEnd % 100).padStart(2, '0')}`,
      };
    }
  }
  // Handle OCR dropped hyphen inside parentheses or standalone 6-digit AY like "(202324)" -> 2023–24
  const compactRange = /\b(20[1-4]\d)(\d{2})\b/.exec(s);
  if (compactRange) {
    const startYear = Number(compactRange[1]);
    const endTwo = Number(compactRange[2]);
    if (endTwo === (startYear + 1) % 100 || endTwo === (startYear + 2) % 100) {
      const endYear = Math.floor(startYear / 100) * 100 + endTwo;
      return {
        startYear,
        endYear,
        label: `${startYear}–${String(endYear % 100).padStart(2, '0')}`,
      };
    }
  }
  const single = /\b(20\d{2})\b/.exec(s);
  if (single) {
    const startYear = Number(single[1]);
    const endYear = startYear + 1;
    return {
      startYear,
      endYear,
      label: `${startYear}–${String(endYear % 100).padStart(2, '0')}`,
    };
  }
  return null;
}

export function parseSemesterNumber(raw: string | number | null | undefined): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const n = Math.round(raw);
    return n >= 1 && n <= 10 ? n : null;
  }
  const s = String(raw || '').trim();
  if (!s) return null;
  // Clean common noise like "Semester", "Sem", "." and OCR Roman confusions (Vl -> VI, lV/fV/lY -> IV, IIT/TIT/111 -> III, IT/T1/11/ll -> II)
  const cleaned = s
    .replace(/\b(semester|sem\.?)\b/gi, ' ')
    .replace(/\bV[l1|I]{3}\b/g, 'VIII')
    .replace(/\bV[l1|I]{2}\b/g, 'VII')
    .replace(/\b(?:V[l1|]|Yr)\b/g, 'VI')
    .replace(/\b(?:[l1|If]V|[l1|]Y|1AY%?)\b/gi, 'IV')
    .replace(/\b[l1|]X\b/g, 'IX')
    .replace(/\b(?:IIT|IIl|lll|Ill|lII|TII|TIT|111|HI)\b/g, 'III')
    .replace(/\b(?:ll|Il|lI|IT|T1|11|17)\b/g, 'II')
    .replace(/^\s*Y\s*$/, 'V')
    .trim();
  // Try explicit digits 1..10 first (e.g. "4", "4th", "10")
  const digitMatch = /\b(10|[1-9])(?:st|nd|rd|th)?\b/i.exec(cleaned);
  if (digitMatch) return Number(digitMatch[1]);
  // Try Roman numerals longest-first so IV is matched before I/V
  for (const [re, val] of ROMAN_SEMESTERS) {
    if (re.test(cleaned)) return val;
  }
  return null;
}

export function parseCourseFromOrderText(
  raw: string | null | undefined,
  regNo?: string,
): {
  course: 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)';
  courseKey: 'LLB' | 'BALLB';
  courseSpan: 3 | 5;
  totalSemesters: 6 | 10;
} {
  const clean = String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (clean.includes('BALLB') || clean.includes('5YEAR') || clean.includes('5YR')) {
    return {
      course: 'B.A. LL.B. (5-Year)',
      courseKey: 'BALLB',
      courseSpan: 5,
      totalSemesters: 10,
    };
  }
  if (clean.includes('LLB') || clean.includes('3YEAR') || clean.includes('3YR')) {
    return {
      course: 'LL.B. (3-Year)',
      courseKey: 'LLB',
      courseSpan: 3,
      totalSemesters: 6,
    };
  }
  // Fallback to AKNU register number course digits (96 = B.A. LL.B., 97 = LL.B.)
  const digits = String(regNo || '').replace(/\D/g, '');
  const m = /^\d{2}\d{3}(96|97)\d{3,6}$/.exec(digits);
  if (m && m[1] === '96') {
    return {
      course: 'B.A. LL.B. (5-Year)',
      courseKey: 'BALLB',
      courseSpan: 5,
      totalSemesters: 10,
    };
  }
  return {
    course: 'LL.B. (3-Year)',
    courseKey: 'LLB',
    courseSpan: 3,
    totalSemesters: 6,
  };
}

export function inferOriginalBatchFromRegNo(
  regNo: string,
  courseHint?: string,
): string {
  const digits = String(regNo || '').replace(/\D/g, '');
  const m = /^(\d{2})(\d{3})(96|97)(\d{3,6})$/.exec(digits);
  if (!m) return '';
  const startYear = 2000 + Number(m[1]);
  const span = m[3] === '96' || courseHint?.includes('5-Year') ? 5 : 3;
  return `${startYear}–${String((startYear + span) % 100).padStart(2, '0')}`;
}

/**
 * Core university cohort continuation formula:
 *
 * When a student is admitted/readmitted into `targetSemester` for Academic Year `ayStart–(ayStart+1)`:
 *   studyYear = ceil(targetSemester / 2)
 *   continuingBatchStart = ayStart - (studyYear - 1)
 *   continuingBatch = `${continuingBatchStart}–${(continuingBatchStart + courseSpan) % 100}`
 *
 * Verified examples (AY 2025-26):
 *   - LL.B. (3-Year) Sem IV (Year 2): 2025 - (2 - 1) = 2024 → Batch 2024–27
 *   - LL.B. (3-Year) Sem II (Year 1): 2025 - (1 - 1) = 2025 → Batch 2025–28
 *   - LL.B. (3-Year) Sem VI (Year 3): 2025 - (3 - 1) = 2023 → Batch 2023–26
 *   - B.A. LL.B. (5-Year) Sem II (Year 1): 2025 - 0 = 2025 → Batch 2025–30
 *   - B.A. LL.B. (5-Year) Sem X (Year 5): 2025 - 4 = 2021 → Batch 2021–26
 */
export function computeContinuingBatch(
  courseText: string,
  targetAcademicYear: string,
  targetSemester: number,
  regNo?: string,
): ContinuingBatchResult | null {
  const ay = parseAcademicYear(targetAcademicYear);
  if (!ay) return null;
  const courseInfo = parseCourseFromOrderText(courseText, regNo);
  const clampedSem = Math.max(1, Math.min(courseInfo.totalSemesters, Math.round(targetSemester)));
  const studyYear = Math.ceil(clampedSem / 2);
  const continuingBatchStart = ay.startYear - (studyYear - 1);
  const continuingBatchEnd = continuingBatchStart + courseInfo.courseSpan;
  const continuingBatch = `${continuingBatchStart}–${String(continuingBatchEnd % 100).padStart(2, '0')}`;

  return {
    course: courseInfo.course,
    courseKey: courseInfo.courseKey,
    courseSpan: courseInfo.courseSpan,
    totalSemesters: courseInfo.totalSemesters,
    academicYear: ay.label,
    academicYearStart: ay.startYear,
    targetSemester: clampedSem,
    studyYear,
    oddSemester: studyYear * 2 - 1,
    evenSemester: studyYear * 2,
    continuingBatchStart,
    continuingBatchEnd,
    continuingBatch,
  };
}

/**
 * Generates the complete Academic Year ↔ Semester ↔ Active Batch schedule
 * so registrars can see which batch writes which semesters in any Academic Year.
 */
export function getCohortScheduleForAcademicYear(
  academicYear: string,
  course: 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)',
): CohortScheduleRow[] {
  const ay = parseAcademicYear(academicYear);
  if (!ay) return [];
  const span = course === 'B.A. LL.B. (5-Year)' ? 5 : 3;
  const rows: CohortScheduleRow[] = [];
  for (let studyYear = 1; studyYear <= span; studyYear++) {
    const batchStart = ay.startYear - (studyYear - 1);
    const batchEnd = batchStart + span;
    const oddSemester = studyYear * 2 - 1;
    const evenSemester = studyYear * 2;
    rows.push({
      studyYear,
      yearRoman: ROMAN_LABELS[studyYear] || String(studyYear),
      oddSemester,
      evenSemester,
      oddRoman: ROMAN_LABELS[oddSemester] || String(oddSemester),
      evenRoman: ROMAN_LABELS[evenSemester] || String(evenSemester),
      batchStart,
      batchEnd,
      batchLabel: `${batchStart}–${String(batchEnd % 100).padStart(2, '0')}`,
    });
  }
  return rows;
}

/**
 * Inverse lookup: given a student's active batch (e.g. "2024–27") and an Academic Year (e.g. "2025–26"),
 * returns which study year and odd/even semesters that batch writes in that academic year.
 */
export function getExpectedSemestersForBatchInAY(
  batch: string,
  academicYear: string,
  course?: string,
): { studyYear: number; oddSemester: number; evenSemester: number; inCourseWindow: boolean } | null {
  const ay = parseAcademicYear(academicYear);
  const bm = /^(\d{4})/.exec(String(batch || '').trim());
  if (!ay || !bm) return null;
  const batchStart = Number(bm[1]);
  const span = parseCourseFromOrderText(course || '').courseSpan;
  const studyYear = ay.startYear - batchStart + 1;
  const inCourseWindow = studyYear >= 1 && studyYear <= span;
  return {
    studyYear,
    oddSemester: studyYear * 2 - 1,
    evenSemester: studyYear * 2,
    inCourseWindow,
  };
}

export function isRgilCollege(collegeName: string | null | undefined): boolean {
  const s = String(collegeName || '').toLowerCase();
  if (!s.trim()) return false;
  if (/\brgil\b/.test(s)) return true;
  // Explicitly exclude unrelated Rajiv Gandhi PG / Degree / MBA colleges in Rajamahendravaram (Rjy)
  const isNonLawRajiv =
    /(pg\s*courses|degree\s*college|\bmba\b|\bmca\b|\bm\.?sc\b|rajamahendravaram|\brjy\b)/.test(s) &&
    !/(law|larv|kakinada|kkd)/.test(s);
  if (isNonLawRajiv) return false;
  if (/rajiv\s*gandhi/.test(s) && /(law|larv|inst|lnst|kakinada|kkd)/.test(s)) return true;
  if (/institute\s+of\s+law/.test(s) && /kakinada/.test(s)) return true;
  return false;
}

export function classifyReadmissionDirection(
  prevCollege: string | null | undefined,
  targetCollege: string | null | undefined,
  regNo?: string,
): ReadmissionDirection {
  const prevIsRgil = isRgilCollege(prevCollege);
  const targetIsRgil = isRgilCollege(targetCollege);

  if (prevIsRgil && targetIsRgil) return 'readmission_rgil';
  if (!prevIsRgil && targetIsRgil) return 'transfer_in_rgil';
  if (prevIsRgil && !targetIsRgil) return 'transfer_out_rgil';

  // If college names were blank in a simple CSV, fall back to AKNU college code 902 = RGIL
  const cleanPrev = String(prevCollege || '').trim();
  const cleanTarget = String(targetCollege || '').trim();
  if (!cleanPrev && !cleanTarget) {
    const digits = String(regNo || '').replace(/\D/g, '');
    if (/^\d{2}902(96|97)\d{3,6}$/.test(digits)) {
      return 'readmission_rgil';
    }
  }
  return 'other_college';
}

export function cleanRegNoDigits(raw: string | null | undefined): string {
  const trimmed = String(raw || '')
    .trim()
    // Strip vertical table-border pipe characters so "| 2190197083" or "239029600014 |" don't gain stray "1"s
    .replace(/^[|\s]+|[|\s]+$/g, '')
    .replace(/\s*\|\s*/g, '');
  if (!trimmed) return '';
  // Strip spaces/hyphens/dots often introduced by OCR, then fix common OCR digit confusions
  const compactStr = trimmed.replace(/[\s.-]+/g, '');
  const ocrFixed = compactStr
    .replace(/[Il!tr]/g, '1')
    .replace(/[Oo]/g, '0')
    .replace(/[sS]/g, '5')
    .replace(/B/g, '8')
    .replace(/Z/g, '2')
    .replace(/G/g, '6');
  const digits = ocrFixed.replace(/\D/g, '');
  if (digits.length === 10 || digits.length === 12) {
    return digits;
  }
  // If OCR attached 1-2 stray vertical-border digits in front of a valid 10- or 12-digit AKNU Regd.No
  if (digits.length > 10 && digits.length <= 15) {
    for (const targetLen of [12, 10]) {
      if (digits.length > targetLen && digits.length - targetLen <= 3) {
        const suffix = digits.slice(digits.length - targetLen);
        if (/^(1[5-9]|2[0-9])\d{3}(96|97|98|\d{2})\d+$/.test(suffix)) {
          return suffix;
        }
      }
    }
  }
  return digits.length >= 8 ? digits : compactStr;
}

export function normalizeReadmissionRow(
  raw: RawReadmissionRowInput,
  fallbackAcademicYear: string,
  index: number,
): NormalizedReadmissionEntry {
  const regNo = cleanRegNoDigits(raw.regNo);
  const studentName = String(raw.studentName || '')
    .trim()
    .replace(/\s+/g, ' ');
  const prevCourseRaw = String(raw.prevCourse || '').trim();
  const targetCourseRaw = String(raw.targetCourse || prevCourseRaw).trim();
  const courseInfo = parseCourseFromOrderText(targetCourseRaw || prevCourseRaw, regNo);

  const prevAyParsed = parseAcademicYear(raw.prevAcademicYear);
  const targetAyParsed =
    parseAcademicYear(raw.targetAcademicYear) || parseAcademicYear(fallbackAcademicYear);

  const prevSemester = parseSemesterNumber(raw.prevSemester);
  // If targetSemester wasn't in its own column, check remarks ("Eligible for IV Semester...")
  let targetSemester = parseSemesterNumber(raw.targetSemester);
  const remarks = String(raw.remarks || '').trim();
  if (!targetSemester && remarks) {
    const remMatch = /eligible\s+for\s+([IVX\d]{1,4})\s*(?:st|nd|rd|th)?\s*sem/i.exec(remarks);
    if (remMatch) targetSemester = parseSemesterNumber(remMatch[1]);
  }

  const targetAyLabel = targetAyParsed?.label || fallbackAcademicYear || currentAcademicYearLabel();
  const prevAyLabel = prevAyParsed?.label || String(raw.prevAcademicYear || '').trim();

  const continuing =
    targetSemester && targetAyLabel
      ? computeContinuingBatch(courseInfo.course, targetAyLabel, targetSemester, regNo)
      : null;

  let originalBatch = inferOriginalBatchFromRegNo(regNo, courseInfo.course);
  if (!originalBatch && prevSemester && prevAyLabel) {
    const prevCalc = computeContinuingBatch(courseInfo.course, prevAyLabel, prevSemester, regNo);
    if (prevCalc) originalBatch = prevCalc.continuingBatch;
  }

  const prevCollege = String(raw.prevCollege || '').trim();
  const targetCollege = String(raw.targetCollege || '').trim();
  const direction = classifyReadmissionDirection(prevCollege, targetCollege, regNo);

  const breakRaw = String(raw.breakOfStudyYears || '').trim();
  const breakOfStudyYears = /^[-–—]+$/.test(breakRaw) ? '' : breakRaw;

  return {
    rowKey: `readm-${index + 1}-${regNo || 'row'}`,
    sNo: String(raw.sNo ?? index + 1).trim(),
    studentName,
    regNo,
    course: courseInfo.course,
    courseKey: courseInfo.courseKey,
    prevCourseRaw,
    prevAcademicYear: prevAyLabel,
    prevSemester,
    prevCollege,
    breakOfStudyYears,
    targetCourseRaw,
    targetAcademicYear: targetAyLabel,
    targetSemester,
    targetCollege,
    remarks,
    originalBatch,
    continuingBatch: continuing?.continuingBatch || '',
    studyYear: continuing?.studyYear ?? null,
    direction,
    hasBacklogNote: /backlog|arrear|supplementary/i.test(remarks),
  };
}

function stringEditDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[n];
}

function nameTokens(name: string): string[] {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function nameOverlapScore(a: string, b: string): number {
  const ta = nameTokens(a);
  const tb = nameTokens(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  let hits = 0;
  for (const w of ta) {
    if (tb.some((x) => x === w || (w.length >= 4 && x.length >= 4 && stringEditDistance(w, x) <= 1))) {
      hits++;
    }
  }
  return hits / Math.max(ta.length, tb.length);
}

/**
 * Matches a parsed readmission row against the college's StudentRecord database.
 * Uses exact register number first, then OCR-tolerant fuzzy register number + name match,
 * then name + course match.
 */
export function matchReadmissionToStudent(
  entry: NormalizedReadmissionEntry,
  students: StudentRecord[],
): MatchedReadmissionResult {
  const active = students.filter((s) => !s.deleted);
  const cleanTargetReg = cleanRegNoDigits(entry.regNo);

  const recommendFor = (stu: StudentRecord | null): StudentStatus => {
    if (entry.direction === 'transfer_out_rgil') return 'Discontinued';
    if (stu && stu.arrearsCount > 0) return 'Arrears';
    return 'Provisional';
  };

  if (cleanTargetReg) {
    const exact = active.find((s) => cleanRegNoDigits(s.regNo) === cleanTargetReg);
    if (exact) {
      return {
        student: exact,
        matchType: 'exact_reg',
        confidenceNote: 'Exact register number match',
        recommendedStatus: recommendFor(exact),
      };
    }

    // OCR tolerance: 1–2 digit typo in regNo + name overlap
    let bestFuzzy: { stu: StudentRecord; dist: number; overlap: number } | null = null;
    for (const s of active) {
      const sReg = cleanRegNoDigits(s.regNo);
      if (!sReg || Math.abs(sReg.length - cleanTargetReg.length) > 2) continue;
      const dist = stringEditDistance(sReg, cleanTargetReg);
      if (dist <= 2) {
        const overlap = nameOverlapScore(entry.studentName, s.fullName);
        if (overlap >= 0.5 && (!bestFuzzy || dist < bestFuzzy.dist || overlap > bestFuzzy.overlap)) {
          bestFuzzy = { stu: s, dist, overlap };
        }
      }
    }
    if (bestFuzzy) {
      return {
        student: bestFuzzy.stu,
        matchType: 'fuzzy_reg',
        confidenceNote: `Close reg no. (${bestFuzzy.stu.regNo}) & name match — please verify`,
        recommendedStatus: recommendFor(bestFuzzy.stu),
      };
    }
  }

  // Fallback: strong name match in same course
  if (entry.studentName) {
    let bestName: { stu: StudentRecord; score: number } | null = null;
    for (const s of active) {
      if (s.course !== entry.course) continue;
      const score = nameOverlapScore(entry.studentName, s.fullName);
      if (score >= 0.8 && (!bestName || score > bestName.score)) {
        bestName = { stu: s, score };
      }
    }
    if (bestName) {
      return {
        student: bestName.stu,
        matchType: 'name_match',
        confidenceNote: `Matched by student name (${bestName.stu.regNo}) — please verify`,
        recommendedStatus: recommendFor(bestName.stu),
      };
    }
  }

  return {
    student: null,
    matchType: 'none',
    confidenceNote:
      entry.direction === 'transfer_in_rgil'
        ? 'Transfer-in student (can be added as new RGIL student)'
        : 'Not found in database yet',
    recommendedStatus: recommendFor(null),
  };
}
