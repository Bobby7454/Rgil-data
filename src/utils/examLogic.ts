import {
  courseKeyOf,
  decodeRegNo,
  notificationProgrammeKeyOf,
  normKey,
  normProgramme,
  parseBatchSpan,
  totalSemestersForCourse,
} from '../data/aknuCatalog';
import { normalizeAcademicYear, normalizeBatchLabel } from './examFeeNormalization';
import type {
  BatchSemesterProgressRecord,
  CandidateComponentAttentionFilter,
  CandidateRegularComponent,
  CandidateStatusFilterOption,
  CandidateAllocatedReceiptItem,
  CandidateSupplementarySemesterComponent,
  CombinedExamCandidate,
  ComponentPendingBadge,
  CrossTypeSurplusSuggestion,
  DetectedBatchOutlier,
  DetectedBatchSemesterSummary,
  ExamAcknowledgementRecord,
  ExamCandidateItem,
  ExamCandidatePaperItem,
  ExamFeeCaptureMode,
  ExamFeeClassification,
  ExamFeeScheduleRecord,
  ExamFeeTimingClassification,
  ExamNotificationPreviewResponse,
  ExamNotificationPreviewTarget,
  ExamNotificationRecord,
  ExamRegistrationStatus,
  LastChanceRule,
  NotificationOptionalTargetSpec,
  NotificationProgrammeKey,
  PaperCatalogRecord,
  PaperCatalogType,
  PaperResultRecord,
  StudentArrearAdjustmentRecord,
  StudentOptionalChoiceRecord,
  StudentRecord,
  StudentSemesterOverrideRecord,
  StudentSupplementarySelectionRecord,
  SupplementarySemesterBreakdown,
} from '../types/academic';

export interface CatalogSeedSpec {
  programme: 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)';
  courseKey: 'LLB' | 'BALLB';
  semester: number;
  paperCode: string;
  paperOrder: number;
  paperName: string;
  officialLabel: string;
  paperType: PaperCatalogType;
  optionalGroup: string;
  countsForFee: boolean;
  maxInternal: number;
  maxExternal: number;
  credits: number;
}

export const DEFAULT_FEE_SCHEDULE_RATES = {
  regularFeePerSemester: 1000,
  supplementaryTier1Fee: 500,
  supplementaryTier2Fee: 750,
  supplementaryTier3PlusFee: 1000,
  supplementarySeminarFlatFee: 1000,
};

export const CATALOG_INCONSISTENCIES: string[] = [
  'Existing code in aknuCatalog.ts treated both Banking Law / Insurance Law and Media Law / International Human Rights as optional in LL.B Sem 5 and B.A. LL.B Sem 9; the official subject catalog makes Insurance Law mandatory and keeps only Media Law / International Human Rights as optional.',
  'B.A. LL.B Sem 1 official label reads "Law of Contracts-I (General Principles of Contract (Secs 1 to 75) including Specific Relief Act)", matching LL.B Sem 1, whereas older records omitted "-I".',
  'B.A. LL.B Sem 4 official label uses "Sociology-II (Sociology Theories)" while some historical AKNU memos label it "Sociological Theories".',
  'B.A. LL.B Sem 6 uses "Family Law-II (Succession)" while LL.B Sem 2 uses "Family Law-II (Succession Law)".',
  'Optional papers in B.A. LL.B (Sem 9 & 10) and LL.B (Sem 5 & 6) are stored with distinct optional_group keys (BALLB-S9-OPT / BALLB-S10-OPT vs LLB-S5-OPT / LLB-S6-OPT) while sharing identical underlying subject choices.',
];

export function cleanNormalizedPaperName(label: string): string {
  return label
    .replace(/\bInterpretation of Status\b/gi, 'Interpretation of Statutes')
    .replace(/\s+/g, ' ')
    .trim();
}

function makeSeed(
  courseKey: 'LLB' | 'BALLB',
  semester: number,
  paperOrder: number,
  paperCode: string,
  officialLabel: string,
  opts?: {
    paperType?: PaperCatalogType;
    optionalGroup?: string;
    maxInternal?: number;
    maxExternal?: number;
    credits?: number;
    paperName?: string;
  },
): CatalogSeedSpec {
  const paperType = opts?.paperType || 'theory';
  return {
    programme: courseKey === 'BALLB' ? 'B.A. LL.B. (5-Year)' : 'LL.B. (3-Year)',
    courseKey,
    semester,
    paperCode,
    paperOrder,
    paperName: opts?.paperName || cleanNormalizedPaperName(officialLabel),
    officialLabel,
    paperType,
    optionalGroup: opts?.optionalGroup || '',
    // Business rule: all papers count for fees
    countsForFee: true,
    maxInternal: opts?.maxInternal ?? (paperType === 'seminar_clinical' ? 0 : 25),
    maxExternal: opts?.maxExternal ?? (paperType === 'seminar_clinical' ? 100 : 75),
    credits: opts?.credits ?? (paperType === 'seminar_clinical' ? 2 : 6),
  };
}

function commonUpperSems(
  courseKey: 'LLB' | 'BALLB',
  s3: number,
  s4: number,
  s5: number,
  s6: number,
): CatalogSeedSpec[] {
  const prefix = courseKey;
  return [
    makeSeed(courseKey, s3, 1, `${prefix}-S${s3}-01`, 'Property Laws including Transfer of Property Act and Easements Act'),
    makeSeed(courseKey, s3, 2, `${prefix}-S${s3}-02`, 'Labour and Industrial Law-I'),
    makeSeed(courseKey, s3, 3, `${prefix}-S${s3}-03`, 'Company Law'),
    makeSeed(courseKey, s3, 4, `${prefix}-S${s3}-04`, 'Administrative Law'),
    makeSeed(courseKey, s3, 5, `${prefix}-S${s3}-05`, 'Interpretation of Statutes and Principles of Legislation'),
    makeSeed(courseKey, s3, 6, `${prefix}-S${s3}-SEM`, 'Seminar & Clinical Legal Education', {
      paperType: 'seminar_clinical',
    }),

    makeSeed(courseKey, s4, 1, `${prefix}-S${s4}-01`, 'Labour and Industrial Law-II'),
    makeSeed(courseKey, s4, 2, `${prefix}-S${s4}-02`, 'Public International Law'),
    makeSeed(courseKey, s4, 3, `${prefix}-S${s4}-03`, 'Principles of Taxation Law'),
    makeSeed(courseKey, s4, 4, `${prefix}-S${s4}-04`, 'Intellectual Property Rights Litigation'),
    makeSeed(courseKey, s4, 5, `${prefix}-S${s4}-05`, 'Land Laws'),
    makeSeed(courseKey, s4, 6, `${prefix}-S${s4}-SEM`, 'Seminar & Clinical Legal Education', {
      paperType: 'seminar_clinical',
    }),

    makeSeed(courseKey, s5, 1, `${prefix}-S${s5}-01`, 'Civil Procedure Code and Limitation Act'),
    makeSeed(
      courseKey,
      s5,
      2,
      `${prefix}-S${s5}-02`,
      'Law of Crimes-II (Bharatiya Nagarika Suraksha Sanhita, Juvenile Justice Act and Probation of Offenders Act)',
    ),
    makeSeed(courseKey, s5, 3, `${prefix}-S${s5}-03`, 'Law of Evidence (Bharatiya Sakshya Adhiniyam)'),
    makeSeed(courseKey, s5, 4, `${prefix}-S${s5}-04`, 'Insurance Law'),
    makeSeed(courseKey, s5, 5, `${prefix}-S${s5}-05A`, 'Media Law including Right to Information', {
      paperType: 'optional',
      optionalGroup: `${prefix}-S${s5}-OPT`,
    }),
    makeSeed(courseKey, s5, 6, `${prefix}-S${s5}-05B`, 'International Human Rights', {
      paperType: 'optional',
      optionalGroup: `${prefix}-S${s5}-OPT`,
    }),
    makeSeed(courseKey, s5, 7, `${prefix}-S${s5}-SEM`, 'Seminar & Clinical Legal Education', {
      paperType: 'seminar_clinical',
    }),

    makeSeed(courseKey, s6, 1, `${prefix}-S${s6}-01`, 'Practical Training-I (Drafting, Pleading, Conveyancing)', {
      maxInternal: 100,
      maxExternal: 0,
      credits: 3,
    }),
    makeSeed(
      courseKey,
      s6,
      2,
      `${prefix}-S${s6}-02`,
      'Practical Training-II (Professional Ethics and Professional Accounting System)',
      { maxInternal: 50, maxExternal: 50, credits: 3 },
    ),
    makeSeed(courseKey, s6, 3, `${prefix}-S${s6}-03`, 'Practical Training-III (Alternate Dispute Resolution)', {
      maxInternal: 50,
      maxExternal: 50,
      credits: 3,
    }),
    makeSeed(courseKey, s6, 4, `${prefix}-S${s6}-04`, 'Practical Training-IV (Moot Court Exercise and Internship)', {
      maxInternal: 100,
      maxExternal: 0,
      credits: 3,
    }),
    makeSeed(courseKey, s6, 5, `${prefix}-S${s6}-05A`, 'Penology and Victimology', {
      paperType: 'optional',
      optionalGroup: `${prefix}-S${s6}-OPT`,
    }),
    makeSeed(courseKey, s6, 6, `${prefix}-S${s6}-05B`, 'Women and Criminal Law', {
      paperType: 'optional',
      optionalGroup: `${prefix}-S${s6}-OPT`,
    }),
    makeSeed(courseKey, s6, 7, `${prefix}-S${s6}-SEM`, 'Seminar & Clinical Legal Education', {
      paperType: 'seminar_clinical',
    }),
  ];
}

export const SUBJECT_CATALOG_SEED: CatalogSeedSpec[] = [
  // B.A. LL.B. (5-Year) S1-S6
  makeSeed('BALLB', 1, 1, 'BALLB-S1-01', 'General English-I'),
  makeSeed('BALLB', 1, 2, 'BALLB-S1-02', 'Political Science-I (Principles of Political Science Theory and Organization)'),
  makeSeed('BALLB', 1, 3, 'BALLB-S1-03', 'Economics-I (General Principles of Economics)'),
  makeSeed('BALLB', 1, 4, 'BALLB-S1-04', 'Law of Contracts-I (General Principles of Contract (Secs 1 to 75) including Specific Relief Act)'),
  makeSeed('BALLB', 1, 5, 'BALLB-S1-SEM', 'Seminar & Clinical Legal Education', { paperType: 'seminar_clinical' }),

  makeSeed('BALLB', 2, 1, 'BALLB-S2-01', 'General English-II'),
  makeSeed('BALLB', 2, 2, 'BALLB-S2-02', 'Political Science-II (Foundations of Political Obligations)'),
  makeSeed('BALLB', 2, 3, 'BALLB-S2-03', 'Sociology-I (General Principles of Sociology)'),
  makeSeed('BALLB', 2, 4, 'BALLB-S2-04', 'Law of Contracts-II (Special Contracts)'),
  makeSeed('BALLB', 2, 5, 'BALLB-S2-SEM', 'Seminar & Clinical Legal Education', { paperType: 'seminar_clinical' }),

  makeSeed('BALLB', 3, 1, 'BALLB-S3-01', 'Political Science-III (Indian Political Thought)'),
  makeSeed('BALLB', 3, 2, 'BALLB-S3-02', 'Economics-II (Indian Economic Policy)'),
  makeSeed('BALLB', 3, 3, 'BALLB-S3-03', 'Law of Torts including M.V. Act and Consumer Law'),
  makeSeed('BALLB', 3, 4, 'BALLB-S3-04', 'Constitutional Law-I'),
  makeSeed('BALLB', 3, 5, 'BALLB-S3-SEM', 'Seminar & Clinical Legal Education', { paperType: 'seminar_clinical' }),

  makeSeed('BALLB', 4, 1, 'BALLB-S4-01', 'Political Science-IV (Principles of Public Administration)'),
  makeSeed('BALLB', 4, 2, 'BALLB-S4-02', 'Sociology-II (Sociology Theories)'),
  makeSeed('BALLB', 4, 3, 'BALLB-S4-03', 'Constitutional Law-II'),
  makeSeed('BALLB', 4, 4, 'BALLB-S4-04', 'Law of Crimes-I (Bharatiya Nyaya Sanhita)'),
  makeSeed('BALLB', 4, 5, 'BALLB-S4-SEM', 'Seminar & Clinical Legal Education', { paperType: 'seminar_clinical' }),

  makeSeed('BALLB', 5, 1, 'BALLB-S5-01', 'Political Science-V (International Relations and Organization)'),
  makeSeed('BALLB', 5, 2, 'BALLB-S5-02', 'Economics-III (Money, Banking and Fiscal Policy)'),
  makeSeed('BALLB', 5, 3, 'BALLB-S5-03', 'Family Law-I (Family Relations)'),
  makeSeed('BALLB', 5, 4, 'BALLB-S5-04', 'Environmental Law'),
  makeSeed('BALLB', 5, 5, 'BALLB-S5-05', 'History of Courts, Legislatures and Legal Profession in India'),
  makeSeed('BALLB', 5, 6, 'BALLB-S5-SEM', 'Seminar & Clinical Legal Education', { paperType: 'seminar_clinical' }),

  makeSeed('BALLB', 6, 1, 'BALLB-S6-01', 'Political Science-VI (Local Self Government)'),
  makeSeed('BALLB', 6, 2, 'BALLB-S6-02', 'Sociology-III (Rural, Urban and Tribal Sociology of India)'),
  makeSeed('BALLB', 6, 3, 'BALLB-S6-03', 'Family Law-II (Succession)'),
  makeSeed('BALLB', 6, 4, 'BALLB-S6-04', 'Jurisprudence'),
  makeSeed('BALLB', 6, 5, 'BALLB-S6-05', 'Local Legal Language (Introduction of Law in Telugu)', {
    maxInternal: 25,
    maxExternal: 75,
    credits: 6,
  }),
  makeSeed('BALLB', 6, 6, 'BALLB-S6-SEM', 'Seminar & Clinical Legal Education', { paperType: 'seminar_clinical' }),

  ...commonUpperSems('BALLB', 7, 8, 9, 10),

  // LL.B. (3-Year) S1-S2
  makeSeed('LLB', 1, 1, 'LLB-S1-01', 'Law of Contracts-I (General Principles of Contract (Secs 1 to 75) including Specific Relief Act)'),
  makeSeed('LLB', 1, 2, 'LLB-S1-02', 'Constitutional Law-I'),
  makeSeed('LLB', 1, 3, 'LLB-S1-03', 'Law of Torts including M.V. Act and Consumer Law'),
  makeSeed('LLB', 1, 4, 'LLB-S1-04', 'Law of Crimes-I (Bharatiya Nyaya Sanhita)'),
  makeSeed('LLB', 1, 5, 'LLB-S1-05', 'Family Law-I (Family Relations)'),
  makeSeed('LLB', 1, 6, 'LLB-S1-SEM', 'Seminar & Clinical Legal Education', { paperType: 'seminar_clinical' }),

  makeSeed('LLB', 2, 1, 'LLB-S2-01', 'Law of Contracts-II (Special Contracts)'),
  makeSeed('LLB', 2, 2, 'LLB-S2-02', 'Constitutional Law-II'),
  makeSeed('LLB', 2, 3, 'LLB-S2-03', 'Environmental Law'),
  makeSeed('LLB', 2, 4, 'LLB-S2-04', 'Jurisprudence'),
  makeSeed('LLB', 2, 5, 'LLB-S2-05', 'Family Law-II (Succession Law)'),
  makeSeed('LLB', 2, 6, 'LLB-S2-SEM', 'Seminar & Clinical Legal Education', { paperType: 'seminar_clinical' }),

  ...commonUpperSems('LLB', 3, 4, 5, 6),
];

export function parseBatchStartYear(batch?: string | null, regNo?: string | null): number | null {
  const parsed = parseBatchSpan(normalizeBatchLabel(batch, undefined, regNo));
  if (parsed) return parsed.startYear;
  const m = /^(20\d{2})/.exec(String(batch || '').trim());
  if (m) return Number(m[1]);
  const decoded = regNo ? decodeRegNo(regNo).batchYear : undefined;
  return decoded ? Number(decoded) : null;
}

export function parseAcademicYearStart(academicYear?: string | null): number | null {
  const norm = normalizeAcademicYear(academicYear);
  const m = /^(20\d{2})/.exec(norm || String(academicYear || '').trim());
  if (!m) return null;
  const yr = Number(m[1]);
  return Number.isFinite(yr) ? yr : null;
}

/**
 * Single Regular fee helper per semester (default Rs 1000, editable in notification fee schedule).
 */
export function computeRegularFeeDue(feeSchedule: ExamFeeScheduleRecord | null): number {
  if (!feeSchedule) return DEFAULT_FEE_SCHEDULE_RATES.regularFeePerSemester;
  const val = Number(feeSchedule.regularFeePerSemester);
  return Number.isFinite(val) && val >= 0
    ? Number(val.toFixed(2))
    : DEFAULT_FEE_SCHEDULE_RATES.regularFeePerSemester;
}

/**
 * Single Supplementary fee-calculator function driven by paperType === 'seminar_clinical'
 * and the editable notification fee schedule:
 * - Priced PER SEMESTER, then summed.
 * - If selected arrears in a semester include seminar_clinical => flat seminar fee (default Rs 1000).
 * - Otherwise: 1 paper = tier1 (500), 2 papers = tier2 (750), 3+ papers = tier3Plus (1000).
 */
export function computeSupplementaryFeeDue(
  selectedPapers: Array<{
    semester: number;
    paperCode: string;
    paperType: PaperCatalogType;
  }>,
  feeSchedule: ExamFeeScheduleRecord | null,
): {
  totalFee: number;
  semesterBreakdown: SupplementarySemesterBreakdown[];
} {
  const tier1 =
    feeSchedule && Number.isFinite(Number(feeSchedule.supplementaryTier1Fee))
      ? Number(feeSchedule.supplementaryTier1Fee)
      : DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier1Fee;
  const tier2 =
    feeSchedule && Number.isFinite(Number(feeSchedule.supplementaryTier2Fee))
      ? Number(feeSchedule.supplementaryTier2Fee)
      : DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier2Fee;
  const tier3Plus =
    feeSchedule && Number.isFinite(Number(feeSchedule.supplementaryTier3PlusFee))
      ? Number(feeSchedule.supplementaryTier3PlusFee)
      : DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier3PlusFee;
  const seminarFlat =
    feeSchedule && Number.isFinite(Number(feeSchedule.supplementarySeminarFlatFee))
      ? Number(feeSchedule.supplementarySeminarFlatFee)
      : DEFAULT_FEE_SCHEDULE_RATES.supplementarySeminarFlatFee;

  const bySem = new Map<
    number,
    Array<{ paperCode: string; paperType: PaperCatalogType }>
  >();
  for (const p of selectedPapers) {
    const sem = Number(p.semester);
    if (!Number.isInteger(sem) || sem < 1) continue;
    const list = bySem.get(sem) || [];
    list.push({ paperCode: p.paperCode, paperType: p.paperType });
    bySem.set(sem, list);
  }

  const semesterBreakdown: SupplementarySemesterBreakdown[] = [];
  let totalFee = 0;

  const sortedSems = Array.from(bySem.keys()).sort((a, b) => a - b);
  for (const sem of sortedSems) {
    const papers = bySem.get(sem)!;
    const hasSeminar = papers.some((p) => p.paperType === 'seminar_clinical');
    const count = papers.length;
    let appliedRule: SupplementarySemesterBreakdown['appliedRule'];
    let fee: number;
    if (hasSeminar) {
      appliedRule = 'seminar_flat';
      fee = seminarFlat;
    } else if (count === 1) {
      appliedRule = 'tier_1';
      fee = tier1;
    } else if (count === 2) {
      appliedRule = 'tier_2';
      fee = tier2;
    } else {
      appliedRule = 'tier_3_plus';
      fee = tier3Plus;
    }
    totalFee += fee;
    semesterBreakdown.push({
      semester: sem,
      paperCount: count,
      hasSeminar,
      appliedRule,
      fee: Number(fee.toFixed(2)),
      paperCodes: papers.map((p) => p.paperCode),
    });
  }

  return {
    totalFee: Number(totalFee.toFixed(2)),
    semesterBreakdown,
  };
}

export function isRegularAttemptResult(r: PaperResultRecord): boolean {
  if (!Number.isInteger(r.semester) || r.semester < 1) return false;
  if (r.clearedThrough === 'Regular') return true;
  if (/\bReg(?:ular)?\b/i.test(r.history || '')) return true;
  if (r.clearedThrough === 'Not cleared') {
    if (!/^Supp/i.test(r.session || '') && !/\bSupp\b|\bReval/i.test(r.history || '')) {
      return true;
    }
  }
  if (Number(r.attempts || 0) >= 2) return true;
  return false;
}

export interface ReadmissionChainInput {
  studentId?: string;
  regNo?: string;
  targetSemester?: number | null;
  continuingBatch?: string;
  direction?: string;
  createdAt?: string;
}

export interface StudentSemesterDetectionItem {
  studentId: string;
  regNo: string;
  fullName: string;
  courseKey: 'LLB' | 'BALLB';
  notificationProgrammeKey: NotificationProgrammeKey;
  programme: string;
  batch: string;
  maxRegularResultSemester: number;
  readmittedSemester: number | null;
  hasAnyResults: boolean;
  detectedNextSemester: number; // 0 = Completed
  reason: string;
}

export function expectedCalendarSemesterForBatch(
  batchLabel: string,
  maxSem: number,
  referenceDate: Date = new Date(),
): number | null {
  const startYear = parseBatchStartYear(batchLabel);
  if (startYear === null || !Number.isFinite(referenceDate.getTime())) return null;
  const year = referenceDate.getFullYear();
  const month = referenceDate.getMonth() + 1; // 1..12
  // Academic year odd semesters run Jul–Dec (+ delayed Jan exams); even semesters run Feb–Jun
  const sem =
    month >= 7
      ? (year - startYear) * 2 + 1
      : month === 1
        ? (year - 1 - startYear) * 2 + 1
        : (year - startYear) * 2;
  if (sem < 1) return null;
  if (sem > maxSem) return 0; // Completed course duration
  return sem;
}

export function parseNotificationReferenceDate(
  examStartDate?: string,
  sessionLabel?: string,
): Date | undefined {
  const iso = String(examStartDate || '').trim();
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]) - 1;
    const d = Number(isoMatch[3]);
    if (y >= 2000 && m >= 0 && m <= 11 && d >= 1 && d <= 31) {
      return new Date(y, m, d);
    }
  }
  const sess = String(sessionLabel || '').trim();
  if (sess) {
    const months: Record<string, number> = {
      jan: 0,
      january: 0,
      feb: 1,
      february: 1,
      mar: 2,
      march: 2,
      apr: 3,
      april: 3,
      may: 4,
      jun: 5,
      june: 5,
      jul: 6,
      july: 6,
      aug: 7,
      august: 7,
      sep: 8,
      sept: 8,
      september: 8,
      oct: 9,
      october: 9,
      nov: 10,
      november: 10,
      dec: 11,
      december: 11,
    };
    const m = /\b([A-Za-z]{3,9})\s*[-,/\s]?\s*(20\d{2})\b/.exec(sess);
    if (m) {
      const monthIdx = months[m[1].toLowerCase()];
      const year = Number(m[2]);
      if (monthIdx !== undefined && year >= 2000) {
        return new Date(year, monthIdx, 15);
      }
    }
  }
  return undefined;
}

export function detectStudentAndBatchSemesters(params: {
  students: StudentRecord[];
  results: PaperResultRecord[];
  readmissionHistory?: ReadmissionChainInput[];
  batchProgress?: BatchSemesterProgressRecord[];
  lastChanceRules?: LastChanceRule[];
  referenceDate?: Date;
}): {
  studentDetections: Map<string, StudentSemesterDetectionItem>;
  batches: DetectedBatchSemesterSummary[];
} {
  const {
    students,
    results,
    readmissionHistory = [],
    batchProgress = [],
    lastChanceRules = [],
    referenceDate = new Date(),
  } = params;

  const regResultsByKey = new Map<string, number>();
  const anyResultsByKey = new Map<string, number>();
  const recordMax = (map: Map<string, number>, key: string, sem: number) => {
    if (!key || !Number.isInteger(sem) || sem < 1) return;
    const prev = map.get(key) || 0;
    if (sem > prev) map.set(key, sem);
  };

  for (const r of results) {
    const idKey = r.studentId ? `id:${r.studentId}` : '';
    const regKey = r.regNo ? `reg:${r.regNo.trim().toUpperCase()}` : '';
    if (idKey) recordMax(anyResultsByKey, idKey, r.semester);
    if (regKey) recordMax(anyResultsByKey, regKey, r.semester);
    if (isRegularAttemptResult(r)) {
      if (idKey) recordMax(regResultsByKey, idKey, r.semester);
      if (regKey) recordMax(regResultsByKey, regKey, r.semester);
    }
  }

  const readmByStudentKey = new Map<string, ReadmissionChainInput>();
  for (const rh of readmissionHistory) {
    if (rh.direction === 'transfer_out') continue;
    if (rh.studentId) readmByStudentKey.set(`id:${rh.studentId}`, rh);
    if (rh.regNo) readmByStudentKey.set(`reg:${rh.regNo.trim().toUpperCase()}`, rh);
  }

  const confirmedBatchMap = new Map<string, BatchSemesterProgressRecord>();
  for (const bp of batchProgress) {
    confirmedBatchMap.set(`${bp.courseKey}|${bp.batch}`, bp);
  }

  const studentDetections = new Map<string, StudentSemesterDetectionItem>();
  const batchGroups = new Map<
    string,
    {
      courseKey: 'LLB' | 'BALLB';
      notificationProgrammeKey: NotificationProgrammeKey;
      programme: string;
      batch: string;
      items: StudentSemesterDetectionItem[];
      maxRegularSem: number;
    }
  >();

  for (const st of students) {
    if (st.deleted || st.transferStatus === 'Transferred Out' || st.status === 'Discontinued') {
      continue;
    }
    const courseKey = courseKeyOf(st.course, st.regNo);
    const notifProgKey = notificationProgrammeKeyOf(st.course, st.regNo);
    const programme = normProgramme(st.course, st.regNo);
    const batch = normalizeBatchLabel(st.batch, programme, st.regNo);
    if (!batch) continue;

    const maxSem = courseKey === 'BALLB' ? 10 : 6;
    const regKey = st.regNo ? `reg:${st.regNo.trim().toUpperCase()}` : '';
    const maxRegularFromRows = Math.max(
      regResultsByKey.get(`id:${st.id}`) || 0,
      regKey ? regResultsByKey.get(regKey) || 0 : 0,
    );
    const maxAnyFromRows = Math.max(
      anyResultsByKey.get(`id:${st.id}`) || 0,
      regKey ? anyResultsByKey.get(regKey) || 0 : 0,
    );
    const hasAnyResults = maxAnyFromRows > 0;
    const readmEntry =
      readmByStudentKey.get(`id:${st.id}`) || (regKey ? readmByStudentKey.get(regKey) : undefined);
    const readmittedSem =
      Number(st.readmittedSemester) >= 1
        ? Number(st.readmittedSemester)
        : readmEntry?.targetSemester && Number(readmEntry.targetSemester) >= 1
          ? Number(readmEntry.targetSemester)
          : null;

    let detectedNextSemester: number;
    let reason: string;

    if (maxRegularFromRows > 0) {
      const nextFromResults = maxRegularFromRows >= maxSem ? 0 : maxRegularFromRows + 1;
      if (readmittedSem && nextFromResults > 0 && readmittedSem > nextFromResults) {
        detectedNextSemester = readmittedSem > maxSem ? 0 : readmittedSem;
        reason = `Readmitted into Sem ${readmittedSem}`;
      } else {
        detectedNextSemester = nextFromResults;
        reason =
          nextFromResults === 0
            ? `Completed Sem ${maxRegularFromRows} (regular)`
            : `Regular results up to Sem ${maxRegularFromRows} → Sem ${nextFromResults}`;
      }
    } else if (readmittedSem) {
      detectedNextSemester = readmittedSem > maxSem ? 0 : readmittedSem;
      reason = `Readmitted into Sem ${readmittedSem}`;
    } else if (Number(st.semestersEntered) > 0) {
      const entered = Number(st.semestersEntered);
      detectedNextSemester = entered >= maxSem ? 0 : entered + 1;
      reason = `No paper rows; semestersEntered=${entered}`;
    } else {
      detectedNextSemester = 1;
      reason = 'No stored results yet (default Sem 1)';
    }

    const item: StudentSemesterDetectionItem = {
      studentId: st.id,
      regNo: st.regNo,
      fullName: st.fullName,
      courseKey,
      notificationProgrammeKey: notifProgKey,
      programme,
      batch,
      maxRegularResultSemester: maxRegularFromRows,
      readmittedSemester: readmittedSem,
      hasAnyResults,
      detectedNextSemester,
      reason,
    };
    studentDetections.set(st.id, item);

    const gKey = `${notifProgKey}|${batch}`;
    const grp = batchGroups.get(gKey) || {
      courseKey,
      notificationProgrammeKey: notifProgKey,
      programme,
      batch,
      items: [],
      maxRegularSem: 0,
    };
    grp.items.push(item);
    if (maxRegularFromRows > grp.maxRegularSem) {
      grp.maxRegularSem = maxRegularFromRows;
    }
    batchGroups.set(gKey, grp);
  }

  const batches: DetectedBatchSemesterSummary[] = [];
  for (const grp of batchGroups.values()) {
    const freq = new Map<number, number>();
    for (const it of grp.items) {
      freq.set(it.detectedNextSemester, (freq.get(it.detectedNextSemester) || 0) + 1);
    }
    const ranked = Array.from(freq.entries()).sort(
      (a, b) => b[1] - a[1] || b[0] - a[0],
    );
    const resultMajoritySemester = ranked[0]?.[0] ?? 1;
    const isTie = ranked.length > 1 && ranked[0][1] === ranked[1][1];

    // Advance batch expected semester with the academic calendar even if the previous semester's results are not yet released
    const maxSemForGrp = grp.courseKey === 'BALLB' ? 10 : 6;
    const calendarSem = expectedCalendarSemesterForBatch(grp.batch, maxSemForGrp, referenceDate);
    let majoritySemester = resultMajoritySemester;
    if (calendarSem === 0) {
      majoritySemester = 0;
    } else if (calendarSem !== null && resultMajoritySemester > 0) {
      majoritySemester = Math.max(resultMajoritySemester, calendarSem);
    }

    const outliers: DetectedBatchOutlier[] = [];
    const noResultsStudents: Array<{ studentId: string; regNo: string; fullName: string }> = [];
    for (const it of grp.items) {
      if (!it.hasAnyResults) {
        noResultsStudents.push({
          studentId: it.studentId,
          regNo: it.regNo,
          fullName: it.fullName,
        });
      }
      if (it.detectedNextSemester !== resultMajoritySemester) {
        outliers.push({
          studentId: it.studentId,
          regNo: it.regNo,
          fullName: it.fullName,
          detectedSemester: it.detectedNextSemester,
          reason: `${it.reason} (batch majority: ${
            resultMajoritySemester === 0 ? 'Completed' : `Sem ${resultMajoritySemester}`
          })`,
        });
      }
    }

    const batchStartYear = parseBatchStartYear(grp.batch);
    const matchedLastChance = lastChanceRules.find(
      (r) => r.year === batchStartYear && r.programme === grp.notificationProgrammeKey,
    );

    const warnings: string[] = [];
    if (isTie) {
      warnings.push(
        `Split cohort tie: ${ranked
          .filter((r) => r[1] === ranked[0][1])
          .map((r) => `${r[0] === 0 ? 'Completed' : `Sem ${r[0]}`} (${r[1]})`)
          .join(' vs ')}`,
      );
    }
    if (outliers.length > 0) {
      warnings.push(
        `${outliers.length} outlier student(s) differ from batch majority (${
          resultMajoritySemester === 0 ? 'Completed' : `Sem ${resultMajoritySemester}`
        })`,
      );
    }
    if (noResultsStudents.length > 0) {
      warnings.push(`${noResultsStudents.length} student(s) have no stored result history yet`);
    }
    if (matchedLastChance) {
      warnings.push(`Last chance batch: ${matchedLastChance.note}`);
    }

    const bpExisting = confirmedBatchMap.get(`${grp.courseKey}|${grp.batch}`);
    batches.push({
      id: `bsp_${grp.courseKey.toLowerCase()}_${grp.batch.replace(/[^a-zA-Z0-9]+/g, '_')}`,
      programme: grp.programme,
      courseKey: grp.courseKey,
      notificationProgrammeKey: grp.notificationProgrammeKey,
      batch: grp.batch,
      majoritySemester,
      highestRegularResultSemester: grp.maxRegularSem,
      activeStudentCount: grp.items.length,
      regularCandidateCount: 0,
      arrearCandidateCount: 0,
      confirmed: Boolean(bpExisting?.confirmed),
      hasConflict: isTie || outliers.length > 0,
      isLastChance: Boolean(matchedLastChance),
      lastChanceNote: matchedLastChance?.note || '',
      outliers,
      noResultsStudents,
      warnings,
    });
  }

  return {
    studentDetections,
    batches: batches.sort(
      (a, b) =>
        b.batch.localeCompare(a.batch) ||
        a.notificationProgrammeKey.localeCompare(b.notificationProgrammeKey),
    ),
  };
}

export function isStudentLastChance(
  batch: string,
  regNo: string,
  notifProgKey: NotificationProgrammeKey,
  lastChanceRules?: LastChanceRule[],
): LastChanceRule | null {
  if (!lastChanceRules || lastChanceRules.length === 0) return null;
  const startYear = parseBatchStartYear(batch, regNo);
  if (startYear === null) return null;
  return (
    lastChanceRules.find((r) => r.year === startYear && r.programme === notifProgKey) || null
  );
}

export function filterCandidatesByStatus(
  items: ExamCandidateItem[],
  statusFilter: CandidateStatusFilterOption,
): ExamCandidateItem[] {
  if (statusFilter === 'PAID') {
    return items.filter((c) =>
      c.combinedDisplayStatus ? c.combinedDisplayStatus === 'Paid' : c.registrationStatus === 'Paid',
    );
  }
  if (statusFilter === 'NOT_PAID') {
    return items.filter((c) =>
      c.combinedDisplayStatus
        ? c.combinedDisplayStatus === 'Not Paid'
        : c.registrationStatus === 'Eligible' || c.registrationStatus === 'Partially Paid',
    );
  }
  if (statusFilter === 'ACKNOWLEDGED') {
    return items.filter(
      (c) =>
        c.combinedDisplayStatus === 'Acknowledged' ||
        c.registrationStatus === 'Acknowledged' ||
        Boolean(c.combinedAcknowledgementNo || c.acknowledgementNo),
    );
  }
  return items;
}

export function filterCandidatesByAttention(
  items: ExamCandidateItem[],
  attentionFilter: CandidateComponentAttentionFilter,
): ExamCandidateItem[] {
  if (attentionFilter === 'ALL') return items;
  if (attentionFilter === 'NEEDS_ATTENTION') {
    return items.filter(
      (c) =>
        Boolean(c.pendingBadge) ||
        Boolean(c.needsVerification) ||
        c.missingOptionalGroups.length > 0 ||
        Boolean(c.hasOverpaymentWarning) ||
        Boolean(c.hasAckConflict) ||
        Boolean(c.hasVoidedAckMissingPayment) ||
        Boolean(c.hasOutOfWindowMatch) ||
        Boolean(c.hasAllocationConfirmationNeeded) ||
        (c.crossTypeSurplusSuggestions && c.crossTypeSurplusSuggestions.length > 0) ||
        Boolean(c.autoIssueBlockedReason) ||
        (c.needsAttentionReasons && c.needsAttentionReasons.length > 0),
    );
  }
  if (attentionFilter === 'ALLOCATION_NEEDS_CONFIRMATION') {
    return items.filter((c) => Boolean(c.hasAllocationConfirmationNeeded));
  }
  if (attentionFilter === 'SURPLUS_SUGGESTION') {
    return items.filter(
      (c) => (c.crossTypeSurplusSuggestions && c.crossTypeSurplusSuggestions.length > 0),
    );
  }
  if (attentionFilter === 'AUTO_ISSUE_BLOCKED') {
    return items.filter((c) => Boolean(c.autoIssueBlockedReason));
  }
  if (attentionFilter === 'REGULAR_PAID_SUPP_PENDING') {
    return items.filter((c) => c.pendingBadge === 'Supplementary pending');
  }
  if (attentionFilter === 'SUPP_PAID_REGULAR_PENDING') {
    return items.filter((c) => c.pendingBadge === 'Regular pending');
  }
  if (attentionFilter === 'NEEDS_VERIFICATION') {
    return items.filter((c) => Boolean(c.needsVerification));
  }
  if (attentionFilter === 'UNALLOCATED_OVERPAID') {
    return items.filter((c) => Boolean(c.hasOverpaymentWarning));
  }
  if (attentionFilter === 'ACK_CONFLICT') {
    return items.filter((c) => Boolean(c.hasAckConflict));
  }
  if (attentionFilter === 'ACK_VOIDED_PAYMENT_MISSING') {
    return items.filter((c) => Boolean(c.hasVoidedAckMissingPayment));
  }
  return items;
}

/**
 * Seeds initial batch_semester_progress values from existing students + results:
 * Highest semester with regular-attempt results for each active student -> +1, taking batch majority (0 if completed).
 */
export function computeInitialBatchSemesterSeeds(
  students: StudentRecord[],
  results: PaperResultRecord[],
  readmissionHistory: ReadmissionChainInput[] = [],
  referenceDate: Date = new Date(),
): Array<{
  programme: 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)';
  courseKey: 'LLB' | 'BALLB';
  batch: string;
  highestResultSemester: number;
  seededSemester: number;
  studentCount: number;
}> {
  const { batches } = detectStudentAndBatchSemesters({
    students,
    results,
    readmissionHistory,
    referenceDate,
  });

  const merged = new Map<
    string,
    {
      programme: 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)';
      courseKey: 'LLB' | 'BALLB';
      batch: string;
      highestResultSemester: number;
      seededSemester: number;
      studentCount: number;
    }
  >();

  for (const b of batches) {
    const prog: 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)' =
      b.courseKey === 'BALLB' ? 'B.A. LL.B. (5-Year)' : 'LL.B. (3-Year)';
    const key = `${b.courseKey}|${b.batch}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, {
        programme: prog,
        courseKey: b.courseKey,
        batch: b.batch,
        highestResultSemester: b.highestRegularResultSemester,
        seededSemester: b.majoritySemester,
        studentCount: b.activeStudentCount,
      });
    } else {
      existing.studentCount += b.activeStudentCount;
      existing.highestResultSemester = Math.max(
        existing.highestResultSemester,
        b.highestRegularResultSemester,
      );
    }
  }

  return Array.from(merged.values()).sort(
    (a, b) => b.batch.localeCompare(a.batch) || a.courseKey.localeCompare(b.courseKey),
  );
}

function defaultCatalogRecords(): PaperCatalogRecord[] {
  return SUBJECT_CATALOG_SEED.map((s) => ({
    id: `cat_${s.paperCode.toLowerCase()}`,
    programme: s.programme,
    courseKey: s.courseKey,
    semester: s.semester,
    paperCode: s.paperCode,
    paperOrder: s.paperOrder,
    paperName: s.paperName,
    officialLabel: s.officialLabel,
    paperType: s.paperType,
    optionalGroup: s.optionalGroup,
    countsForFee: s.countsForFee,
    maxInternal: s.maxInternal,
    maxExternal: s.maxExternal,
    credits: s.credits,
    createdAt: '',
    updatedAt: '',
  }));
}

function progLabelForKey(progKey: NotificationProgrammeKey): string {
  if (progKey === 'BALLB' || progKey === 'BBALLB') return 'B.A. LL.B. (5-Year)';
  return 'LL.B. (3-Year)';
}

export function getRequiredOptionalTargetsForNotification(
  semestersByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] },
  extraSupplementaryByProgramme: { LLB?: number[]; BALLB?: number[]; BBALLB?: number[] } = {},
  catalogInput?: PaperCatalogRecord[],
): NotificationOptionalTargetSpec[] {
  const catalog = catalogInput && catalogInput.length > 0 ? catalogInput : defaultCatalogRecords();
  const progs: NotificationProgrammeKey[] = ['BALLB', 'LLB'];
  const specs: NotificationOptionalTargetSpec[] = [];

  for (const progKey of progs) {
    const courseKey: 'LLB' | 'BALLB' = progKey === 'LLB' ? 'LLB' : 'BALLB';
    const regSems = Array.isArray(semestersByProgramme[progKey])
      ? semestersByProgramme[progKey]!
      : [];
    const extraSems = Array.isArray(extraSupplementaryByProgramme[progKey])
      ? extraSupplementaryByProgramme[progKey]!
      : [];
    const allSems = Array.from(new Set([...regSems, ...extraSems])).sort((a, b) => a - b);

    for (const sem of allSems) {
      const optRows = catalog
        .filter(
          (p) =>
            p.courseKey === courseKey &&
            p.semester === sem &&
            p.paperType === 'optional' &&
            Boolean(p.optionalGroup),
        )
        .sort((a, b) => a.paperOrder - b.paperOrder || a.paperCode.localeCompare(b.paperCode));
      if (optRows.length === 0) continue;
      const groupName = optRows[0].optionalGroup;
      specs.push({
        targetKey: `${progKey}:${sem}`,
        programmeKey: progKey,
        courseKey,
        programmeLabel: progLabelForKey(progKey),
        semester: sem,
        optionalGroup: groupName,
        hasRegularSemester: regSems.includes(sem),
        options: optRows.map((o) => ({
          paperCode: o.paperCode,
          paperName: o.paperName,
          officialLabel: o.officialLabel || o.paperName,
        })),
      });
    }
  }
  return specs;
}

export function findMissingNotificationOptionalTargets(
  semestersByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] },
  optionalPapersByTarget: Record<string, string> | undefined | null,
  catalogInput?: PaperCatalogRecord[],
): NotificationOptionalTargetSpec[] {
  const required = getRequiredOptionalTargetsForNotification(
    semestersByProgramme,
    {},
    catalogInput,
  ).filter((t) => t.hasRegularSemester);
  const map = optionalPapersByTarget || {};
  return required.filter((target) => {
    const chosenCode = String(
      map[target.targetKey] || map[`${target.courseKey}:${target.semester}`] || '',
    )
      .trim()
      .toUpperCase();
    if (!chosenCode) return true;
    return !target.options.some((opt) => opt.paperCode.toUpperCase() === chosenCode);
  });
}

export function getPrefilledOptionalPapers(
  existingNotifications: ExamNotificationRecord[],
  excludeNotificationId?: string,
): {
  optionalPapersByTarget: Record<string, string>;
  prefillSourceByTarget: Record<string, { notificationId: string; title: string }>;
} {
  const sorted = existingNotifications
    .filter((n) => !n.deletedAt && n.id !== excludeNotificationId)
    .slice()
    .sort((a, b) =>
      String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)),
    );

  const optionalPapersByTarget: Record<string, string> = {};
  const prefillSourceByTarget: Record<string, { notificationId: string; title: string }> = {};

  for (const notif of sorted) {
    const map = notif.optionalPapersByTarget || {};
    for (const [k, rawCode] of Object.entries(map)) {
      const code = String(rawCode || '').trim().toUpperCase();
      if (!code) continue;
      if (!optionalPapersByTarget[k]) {
        optionalPapersByTarget[k] = code;
        prefillSourceByTarget[k] = { notificationId: notif.id, title: notif.title };
      }
    }
  }
  return { optionalPapersByTarget, prefillSourceByTarget };
}

export function resolveSupplementaryOptionalPaper(params: {
  courseKey: 'LLB' | 'BALLB';
  notifProgKey: NotificationProgrammeKey;
  semester: number;
  optionalGroup: string;
  options: PaperCatalogRecord[];
  matchedCatalogPaper?: PaperCatalogRecord;
  studentResults: PaperResultRecord[];
  studentChoices: StudentOptionalChoiceRecord[];
  earlierRegistrationPapers?: Array<{ semester: number; paperCode: string; paperName?: string }>;
  notificationOptionalPapers?: Record<string, string>;
}): {
  paper: PaperCatalogRecord | null;
  source: NonNullable<ExamCandidatePaperItem['optionalResolutionSource']>;
  needsVerification: boolean;
  verificationNote: string;
} {
  const {
    courseKey,
    notifProgKey,
    semester,
    optionalGroup,
    options,
    matchedCatalogPaper,
    studentResults,
    studentChoices,
    earlierRegistrationPapers = [],
    notificationOptionalPapers = {},
  } = params;

  const findOpt = (codeOrSubject: string): PaperCatalogRecord | undefined => {
    const clean = String(codeOrSubject || '').trim().toUpperCase();
    if (!clean) return undefined;
    const byCode = options.find((o) => o.paperCode.toUpperCase() === clean);
    if (byCode) return byCode;
    const nq = normKey(codeOrSubject);
    if (nq.length >= 4) {
      return options.find(
        (o) =>
          normKey(o.paperName).includes(nq) ||
          nq.includes(normKey(o.paperName)) ||
          normKey(o.officialLabel).includes(nq),
      );
    }
    return undefined;
  };

  // 1) Exact optional match from this uncleared result row itself
  if (matchedCatalogPaper) {
    const exact = options.find((o) => o.paperCode === matchedCatalogPaper.paperCode);
    if (exact) {
      return {
        paper: exact,
        source: 'earlier_record',
        needsVerification: false,
        verificationNote: '',
      };
    }
  }

  // 2) Student-specific manual exception saved earlier
  const manualException = studentChoices.find(
    (c) =>
      c.semester === semester &&
      (c.isException === true || c.source === 'manual_exception') &&
      (c.optionalGroup === optionalGroup || options.some((o) => o.paperCode === c.paperCode)),
  );
  if (manualException) {
    const matched = options.find((o) => o.paperCode === manualException.paperCode);
    if (matched) {
      return {
        paper: matched,
        source: 'student_exception',
        needsVerification: false,
        verificationNote: '',
      };
    }
  }

  // 3) Earlier results in the same semester for this student
  for (const r of studentResults) {
    if (r.semester !== semester) continue;
    const m = findOpt(r.paperCode) || findOpt(r.subject);
    if (m) {
      return {
        paper: m,
        source: 'earlier_record',
        needsVerification: false,
        verificationNote: '',
      };
    }
  }

  // 4) Earlier registration snapshots or saved result_history/manual choice
  for (const erp of earlierRegistrationPapers) {
    if (erp.semester !== semester) continue;
    const m = findOpt(erp.paperCode) || findOpt(erp.paperName || '');
    if (m) {
      return {
        paper: m,
        source: 'earlier_record',
        needsVerification: false,
        verificationNote: '',
      };
    }
  }
  const historyChoice = studentChoices.find(
    (c) =>
      c.semester === semester &&
      (c.optionalGroup === optionalGroup || options.some((o) => o.paperCode === c.paperCode)),
  );
  if (historyChoice) {
    const matched = options.find((o) => o.paperCode === historyChoice.paperCode);
    if (matched) {
      return {
        paper: matched,
        source: 'earlier_record',
        needsVerification: false,
        verificationNote: '',
      };
    }
  }

  // 5) Fallback to current notification session optional paper -> must mark "Please verify"
  const fallbackCode = String(
    notificationOptionalPapers[`${notifProgKey}:${semester}`] ||
      notificationOptionalPapers[`${courseKey}:${semester}`] ||
      '',
  )
    .trim()
    .toUpperCase();
  if (fallbackCode) {
    const fallbackOpt = options.find((o) => o.paperCode.toUpperCase() === fallbackCode);
    if (fallbackOpt) {
      return {
        paper: fallbackOpt,
        source: 'notification_fallback',
        needsVerification: true,
        verificationNote: 'Please verify',
      };
    }
  }

  return {
    paper: null,
    source: 'missing',
    needsVerification: true,
    verificationNote: 'Please verify',
  };
}

function resolveCatalogPapersForSemester(
  catalog: PaperCatalogRecord[],
  courseKey: 'LLB' | 'BALLB',
  semester: number,
  studentChoices: StudentOptionalChoiceRecord[],
  notifProgKey?: NotificationProgrammeKey,
  notificationOptionalPapers?: Record<string, string>,
): {
  papers: ExamCandidatePaperItem[];
  missingOptionalGroups: ExamCandidateItem['missingOptionalGroups'];
} {
  const semRows = catalog
    .filter((p) => p.courseKey === courseKey && p.semester === semester)
    .sort((a, b) => a.paperOrder - b.paperOrder || a.paperCode.localeCompare(b.paperCode));

  const papers: ExamCandidatePaperItem[] = [];
  const optGroups = new Map<string, PaperCatalogRecord[]>();

  for (const row of semRows) {
    if (row.paperType === 'optional' && row.optionalGroup) {
      const list = optGroups.get(row.optionalGroup) || [];
      list.push(row);
      optGroups.set(row.optionalGroup, list);
      continue;
    }
    papers.push({
      paperCode: row.paperCode,
      paperName: row.paperName,
      officialLabel: row.officialLabel,
      semester: row.semester,
      paperType: row.paperType,
      optionalGroup: row.optionalGroup,
      countsForFee: true,
      selected: true,
    });
  }

  const missingOptionalGroups: ExamCandidateItem['missingOptionalGroups'] = [];
  for (const [group, options] of optGroups.entries()) {
    // Priority 1: per-student explicit exception
    const explicitException = studentChoices.find(
      (c) =>
        c.semester === semester &&
        (c.isException === true || c.source === 'manual_exception') &&
        (c.optionalGroup === group || options.some((o) => o.paperCode === c.paperCode)),
    );
    const exceptionOpt = explicitException
      ? options.find((o) => o.paperCode === explicitException.paperCode)
      : undefined;

    // Priority 2: notification-level session optional paper
    const notifTargetCode = notificationOptionalPapers
      ? String(
          (notifProgKey && notificationOptionalPapers[`${notifProgKey}:${semester}`]) ||
            notificationOptionalPapers[`${courseKey}:${semester}`] ||
            '',
        )
          .trim()
          .toUpperCase()
      : '';
    const sessionOpt = notifTargetCode
      ? options.find((o) => o.paperCode.toUpperCase() === notifTargetCode)
      : undefined;

    // Priority 3: legacy student choice if no notification setting was applied
    const legacyChoice = !sessionOpt
      ? studentChoices.find(
          (c) =>
            c.semester === semester &&
            (c.optionalGroup === group || options.some((o) => o.paperCode === c.paperCode)),
        )
      : undefined;
    const legacyOpt = legacyChoice
      ? options.find((o) => o.paperCode === legacyChoice.paperCode)
      : undefined;

    const chosenOpt = exceptionOpt || sessionOpt || legacyOpt;
    const source: ExamCandidatePaperItem['optionalResolutionSource'] = exceptionOpt
      ? 'student_exception'
      : sessionOpt
        ? 'session_setting'
        : legacyOpt
          ? 'earlier_record'
          : 'missing';

    if (chosenOpt) {
      papers.push({
        paperCode: chosenOpt.paperCode,
        paperName: chosenOpt.paperName,
        officialLabel: chosenOpt.officialLabel,
        semester: chosenOpt.semester,
        paperType: chosenOpt.paperType,
        optionalGroup: chosenOpt.optionalGroup,
        countsForFee: true,
        selected: true,
        optionalResolutionSource: source,
        manualReason: exceptionOpt ? explicitException?.reason : undefined,
      });
    } else {
      missingOptionalGroups.push({
        semester,
        optionalGroup: group,
        options: options.map((o) => ({ paperCode: o.paperCode, paperName: o.paperName })),
      });
    }
  }

  const orderByCode = new Map<string, number>();
  for (const row of semRows) {
    orderByCode.set(row.paperCode.toUpperCase(), row.paperOrder);
  }
  papers.sort((a, b) => {
    const semA = a.paperType === 'seminar_clinical' || /-SEM$/i.test(a.paperCode) ? 1 : 0;
    const semB = b.paperType === 'seminar_clinical' || /-SEM$/i.test(b.paperCode) ? 1 : 0;
    if (semA !== semB) return semA - semB;
    const ordA = orderByCode.get(a.paperCode.toUpperCase()) ?? 999;
    const ordB = orderByCode.get(b.paperCode.toUpperCase()) ?? 999;
    return ordA - ordB || a.paperCode.localeCompare(b.paperCode);
  });

  return { papers, missingOptionalGroups };
}

function matchCatalogPaperForResult(
  catalog: PaperCatalogRecord[],
  courseKey: 'LLB' | 'BALLB',
  semester: number,
  paperCode: string,
  subject: string,
): PaperCatalogRecord | undefined {
  const candidates = catalog.filter(
    (c) => c.courseKey === courseKey && c.semester === semester,
  );
  if (candidates.length === 0) return undefined;

  const cleanCode = String(paperCode || '').trim().toUpperCase();
  const byExactCode = candidates.find((c) => c.paperCode.toUpperCase() === cleanCode);
  if (byExactCode) return byExactCode;

  const q = normKey(subject);
  if (q.length >= 4) {
    const byExactName = candidates.find(
      (c) => normKey(c.paperName) === q || normKey(c.officialLabel) === q,
    );
    if (byExactName) return byExactName;

    const byPartial = candidates.find((c) => {
      const k1 = normKey(c.paperName);
      const k2 = normKey(c.officialLabel);
      return k1.includes(q) || q.includes(k1) || k2.includes(q) || q.includes(k2);
    });
    if (byPartial) return byPartial;
  }

  const orderMatch = /(\d)$/.exec(cleanCode);
  if (orderMatch) {
    const ord = Number(orderMatch[1]);
    const nonOptional = candidates.filter((c) => c.paperOrder === ord);
    if (nonOptional.length === 1) return nonOptional[0];
  }
  return undefined;
}

function isUnclearedResultPaper(r: PaperResultRecord): boolean {
  if (r.status === 'Pass') return false;
  if (r.clearedThrough && r.clearedThrough !== 'Not cleared') return false;
  const g = String(r.grade || '').trim().toUpperCase();
  if (r.status === 'Fail' || r.status === 'AB') return true;
  return (
    g === 'F' ||
    g === 'FAIL' ||
    g === 'AB' ||
    g === 'ABS' ||
    g === 'WH' ||
    g === 'WITHHELD' ||
    g === 'NC' ||
    g === 'I'
  );
}

export function resolveStudentEffectiveSemesters(params: {
  student: StudentRecord;
  batchProgressMap: Map<string, BatchSemesterProgressRecord>;
  overrideMap: Map<string, StudentSemesterOverrideRecord>;
  hasAnyResults?: boolean;
}): {
  courseKey: 'LLB' | 'BALLB';
  courseLabel: string;
  normBatch: string;
  batchCurrentSemester: number | null;
  effectiveSemesters: number[];
  overridden: boolean;
  overrideReason: string;
} {
  const { student, batchProgressMap, overrideMap, hasAnyResults = false } = params;
  const courseKey = courseKeyOf(student.course, student.regNo);
  const courseLabel = normProgramme(student.course, student.regNo);
  const normBatch = normalizeBatchLabel(student.batch, courseLabel, student.regNo);
  const bp = batchProgressMap.get(`${courseKey}|${normBatch}`);
  const batchCurrentSemester = bp && bp.currentSemester > 0 ? bp.currentSemester : null;
  const batchSems = bp
    ? Array.from(
        new Set(
          [bp.currentSemester, ...(bp.additionalSemesters || [])].filter(
            (s) => Number.isInteger(s) && s >= 1,
          ),
        ),
      ).sort((a, b) => a - b)
    : [];

  const ov = overrideMap.get(student.id);
  if (ov && Number.isInteger(ov.overrideSemester) && ov.overrideSemester >= 1) {
    const ovSems = Array.from(
      new Set([ov.overrideSemester, ...(ov.additionalSemesters || [])].filter((s) => s >= 1)),
    ).sort((a, b) => a - b);
    return {
      courseKey,
      courseLabel,
      normBatch,
      batchCurrentSemester,
      effectiveSemesters: ovSems,
      overridden: true,
      overrideReason: ov.reason || '',
    };
  }

  const hasRegNo = Boolean(String(student.regNo || '').trim());
  const hasEnteredSems = Number(student.semestersEntered) > 0;
  const hasReadmittedSem = Number(student.readmittedSemester) >= 1;
  const isFirstYearPendingNoHistory =
    !hasRegNo && !hasEnteredSems && !hasReadmittedSem && !hasAnyResults;

  const effectiveSemesters = isFirstYearPendingNoHistory ? [1] : batchSems;

  return {
    courseKey,
    courseLabel,
    normBatch,
    batchCurrentSemester: batchCurrentSemester ?? (isFirstYearPendingNoHistory ? 1 : null),
    effectiveSemesters,
    overridden: false,
    overrideReason: '',
  };
}

export function buildCandidateListsForNotification(params: {
  notification: ExamNotificationRecord;
  students: StudentRecord[];
  results: PaperResultRecord[];
  catalog: PaperCatalogRecord[];
  batchProgress: BatchSemesterProgressRecord[];
  optionalChoices: StudentOptionalChoiceRecord[];
  semesterOverrides: StudentSemesterOverrideRecord[];
  arrearAdjustments: StudentArrearAdjustmentRecord[];
  supplementarySelections?: StudentSupplementarySelectionRecord[];
  earlierRegistrationPapersByStudent?: Map<
    string,
    Array<{ semester: number; paperCode: string; paperName?: string }>
  >;
  referenceYear?: number;
}): {
  regular: ExamCandidateItem[];
  arrears: ExamCandidateItem[];
} {
  const {
    notification,
    students,
    results,
    catalog,
    batchProgress,
    optionalChoices,
    semesterOverrides,
    arrearAdjustments,
    supplementarySelections = [],
    earlierRegistrationPapersByStudent,
    referenceYear = new Date().getFullYear(),
  } = params;

  const batchProgressMap = new Map<string, BatchSemesterProgressRecord>();
  for (const bp of batchProgress) {
    batchProgressMap.set(`${bp.courseKey}|${bp.batch}`, bp);
  }

  const overrideMap = new Map<string, StudentSemesterOverrideRecord>();
  for (const ov of semesterOverrides) {
    overrideMap.set(ov.studentId, ov);
  }

  const choicesByStudent = new Map<string, StudentOptionalChoiceRecord[]>();
  for (const c of optionalChoices) {
    const list = choicesByStudent.get(c.studentId) || [];
    list.push(c);
    choicesByStudent.set(c.studentId, list);
  }

  const suppSelectionByStudent = new Map<
    string,
    { selected: Set<string>; untickedReasons: Record<string, string> }
  >();
  for (const sel of supplementarySelections) {
    if (!sel.notificationId || sel.notificationId === notification.id) {
      suppSelectionByStudent.set(sel.studentId, {
        selected: new Set(sel.selectedPaperCodes.map((p) => p.toUpperCase())),
        untickedReasons: sel.untickedReasons || {},
      });
    }
  }

  const resultsByStudentKey = new Map<string, PaperResultRecord[]>();
  const addRes = (key: string, r: PaperResultRecord) => {
    if (!key) return;
    const list = resultsByStudentKey.get(key) || [];
    list.push(r);
    resultsByStudentKey.set(key, list);
  };
  for (const r of results) {
    if (r.studentId) addRes(`id:${r.studentId}`, r);
    const reg = String(r.regNo || '').trim().toUpperCase();
    if (reg) addRes(`reg:${reg}`, r);
  }

  const regular: ExamCandidateItem[] = [];
  const arrears: ExamCandidateItem[] = [];
  const notifOptionalMap = notification.optionalPapersByTarget || {};

  for (const st of students) {
    if (st.deleted || st.transferStatus === 'Transferred Out') continue;
    if (st.status === 'Discontinued') continue;

    const stuResById = resultsByStudentKey.get(`id:${st.id}`) || [];
    const stuResByReg = st.regNo
      ? resultsByStudentKey.get(`reg:${st.regNo.trim().toUpperCase()}`) || []
      : [];
    const hasAnyResults = stuResById.length > 0 || stuResByReg.length > 0;

    const resolvedSem = resolveStudentEffectiveSemesters({
      student: st,
      batchProgressMap,
      overrideMap,
      hasAnyResults,
    });
    const {
      courseKey,
      courseLabel,
      normBatch,
      batchCurrentSemester,
      effectiveSemesters,
      overridden,
      overrideReason,
    } = resolvedSem;
    const notifProgKey = notificationProgrammeKeyOf(st.course, st.regNo);
    const lastChanceMatch = isStudentLastChance(
      normBatch,
      st.regNo,
      notifProgKey,
      notification.lastChanceRules,
    );
    const stuChoices = choicesByStudent.get(st.id) || [];

    // 1) Regular candidates: one registration entry per matched semester
    const notifRegularSems =
      (notifProgKey === 'BBALLB'
        ? notification.semestersByProgramme.BBALLB ?? notification.semestersByProgramme.BALLB
        : notification.semestersByProgramme[courseKey]) || [];
    for (const sem of effectiveSemesters) {
      if (!notifRegularSems.includes(sem)) continue;
      const resolvedPapers = resolveCatalogPapersForSemester(
        catalog,
        courseKey,
        sem,
        stuChoices,
        notifProgKey,
        notifOptionalMap,
      );
      regular.push({
        studentId: st.id,
        regNo: st.regNo || '',
        admissionNo: st.admissionNo || '',
        regNoPending: !String(st.regNo || '').trim(),
        fullName: st.fullName,
        fatherName: st.fatherName,
        course: courseLabel,
        courseKey,
        notificationProgrammeKey: notifProgKey,
        batch: normBatch,
        studentStatus: st.status,
        kind: 'Regular',
        regularSemester: sem,
        batchCurrentSemester,
        effectiveSemester: sem,
        semesterOverridden: overridden,
        semesterOverrideReason: overrideReason,
        isLastChance: Boolean(lastChanceMatch),
        lastChanceNote: lastChanceMatch?.note || '',
        papers: resolvedPapers.papers,
        selectedPaperCodes: resolvedPapers.papers.map((p) => p.paperCode),
        semesterBreakdown: [],
        missingOptionalGroups: resolvedPapers.missingOptionalGroups,
        registrationId: null,
        registrationStatus: 'Eligible',
        feeDue: computeRegularFeeDue(notification.feeSchedule),
        feePaid: 0,
        transactionIds: [],
        receiptNos: [],
        acknowledgementNo: '',
      });
    }

    // 2) Supplementary candidates: regular semesters + optional extra supplementary semesters
    const batchStart = parseBatchStartYear(normBatch, st.regNo);
    const refStartYear =
      parseAcademicYearStart(notification.examStartDate?.slice(0, 4)) ?? referenceYear;
    if (
      notification.maxArrearYears > 0 &&
      batchStart !== null &&
      refStartYear - batchStart > notification.maxArrearYears
    ) {
      continue;
    }

    const totalCourseSems = totalSemestersForCourse(courseLabel);
    const extraSuppSems =
      (notifProgKey === 'BBALLB'
        ? notification.extraSupplementaryByProgramme.BBALLB ??
          notification.extraSupplementaryByProgramme.BALLB
        : notification.extraSupplementaryByProgramme[courseKey]) || [];
    const allowedSuppSems = Array.from(
      new Set([...notifRegularSems, ...extraSuppSems]),
    )
      .filter((s) => s >= 1 && s <= totalCourseSems)
      .sort((a, b) => a - b);

    if (allowedSuppSems.length === 0) continue;

    const stuById = resultsByStudentKey.get(`id:${st.id}`) || [];
    const stuByReg = st.regNo
      ? resultsByStudentKey.get(`reg:${st.regNo.trim().toUpperCase()}`) || []
      : [];
    const seenResultIds = new Set<string>();
    const stuResults: PaperResultRecord[] = [];
    for (const r of [...stuById, ...stuByReg]) {
      if (!seenResultIds.has(r.id)) {
        seenResultIds.add(r.id);
        stuResults.push(r);
      }
    }

    const passedKeys = new Set<string>();
    for (const r of stuResults) {
      if (r.status === 'Pass') {
        const ck = normKey(r.paperCode);
        const sk = normKey(r.subject);
        if (ck) passedKeys.add(`${r.semester}|c:${ck}`);
        if (sk) passedKeys.add(`${r.semester}|s:${sk}`);
      }
    }

    const studentAdjustments = arrearAdjustments.filter(
      (a) =>
        a.studentId === st.id &&
        (!a.notificationId || a.notificationId === notification.id),
    );
    const removedCodes = new Map<string, StudentArrearAdjustmentRecord>();
    const addedAdjustments: StudentArrearAdjustmentRecord[] = [];
    for (const adj of studentAdjustments) {
      if (adj.action === 'remove') removedCodes.set(adj.paperCode.toUpperCase(), adj);
      else if (adj.action === 'add') addedAdjustments.push(adj);
    }

    const arrearPapers: ExamCandidatePaperItem[] = [];
    const seenArrearCodes = new Set<string>();
    const savedSelEntry = suppSelectionByStudent.get(st.id);
    const savedSelection = savedSelEntry?.selected;
    const savedReasons = savedSelEntry?.untickedReasons || {};
    const earlierRegPapers = earlierRegistrationPapersByStudent?.get(st.id) || [];

    for (const r of stuResults) {
      if (!isUnclearedResultPaper(r)) continue;
      if (!allowedSuppSems.includes(r.semester)) continue;
      const ck = normKey(r.paperCode);
      const sk = normKey(r.subject);
      if (
        (ck && passedKeys.has(`${r.semester}|c:${ck}`)) ||
        (sk && passedKeys.has(`${r.semester}|s:${sk}`))
      ) {
        continue;
      }
      if (
        notification.maxArrearAttempts > 0 &&
        Number(r.attempts || 1) >= notification.maxArrearAttempts
      ) {
        continue;
      }

      const catMatch = matchCatalogPaperForResult(
        catalog,
        courseKey,
        r.semester,
        r.paperCode,
        r.subject,
      );

      const semOptOptions = catalog.filter(
        (c) =>
          c.courseKey === courseKey &&
          c.semester === r.semester &&
          c.paperType === 'optional' &&
          Boolean(c.optionalGroup),
      );
      const isOptionalSlot =
        semOptOptions.length > 0 &&
        (catMatch?.paperType === 'optional' ||
          (!catMatch && /optional|elective/i.test(r.subject)) ||
          (!catMatch && /0?5[AB]?$/i.test(String(r.paperCode || '').trim())));

      let resolvedCat = catMatch;
      let optionalSource: ExamCandidatePaperItem['optionalResolutionSource'];
      let needsVerification = false;
      let verificationNote = '';

      if (isOptionalSlot) {
        const optRes = resolveSupplementaryOptionalPaper({
          courseKey,
          notifProgKey,
          semester: r.semester,
          optionalGroup: catMatch?.optionalGroup || semOptOptions[0].optionalGroup,
          options: semOptOptions,
          matchedCatalogPaper: catMatch,
          studentResults: stuResults,
          studentChoices: stuChoices,
          earlierRegistrationPapers: earlierRegPapers,
          notificationOptionalPapers: notifOptionalMap,
        });
        if (optRes.paper) {
          resolvedCat = optRes.paper;
        }
        optionalSource = optRes.source;
        needsVerification = optRes.needsVerification;
        verificationNote = optRes.verificationNote;
      }

      const code =
        resolvedCat?.paperCode || r.paperCode || `${courseKey}-S${r.semester}-${r.id.slice(0, 6)}`;
      const codeUpper = code.toUpperCase();
      if (removedCodes.has(codeUpper) || seenArrearCodes.has(codeUpper)) continue;
      seenArrearCodes.add(codeUpper);

      const paperType: PaperCatalogType =
        resolvedCat?.paperType || (/seminar/i.test(r.subject) ? 'seminar_clinical' : 'theory');

      arrearPapers.push({
        paperCode: code,
        paperName: resolvedCat?.paperName || r.subject,
        officialLabel: resolvedCat?.officialLabel || r.subject,
        semester: r.semester,
        paperType,
        optionalGroup: resolvedCat?.optionalGroup || '',
        countsForFee: true,
        selected: savedSelection ? savedSelection.has(codeUpper) : true,
        resultStatus: r.status,
        grade: r.grade,
        attempts: r.attempts,
        optionalResolutionSource: optionalSource,
        needsVerification,
        verificationNote: verificationNote || undefined,
        untickReason: savedReasons[codeUpper] || savedReasons[code] || undefined,
      });
    }

    for (const adj of addedAdjustments) {
      if (!allowedSuppSems.includes(adj.semester)) continue;
      const codeUpper = adj.paperCode.toUpperCase();
      if (seenArrearCodes.has(codeUpper)) continue;
      seenArrearCodes.add(codeUpper);
      const catMatch = catalog.find(
        (c) =>
          c.paperCode.toUpperCase() === codeUpper ||
          (c.courseKey === courseKey &&
            c.semester === adj.semester &&
            normKey(c.paperName) === normKey(adj.paperName)),
      );
      const paperType: PaperCatalogType =
        catMatch?.paperType || (/seminar/i.test(adj.paperName) ? 'seminar_clinical' : 'theory');
      const finalCode = catMatch?.paperCode || adj.paperCode;
      const finalUpper = finalCode.toUpperCase();

      arrearPapers.push({
        paperCode: finalCode,
        paperName: catMatch?.paperName || adj.paperName,
        officialLabel: catMatch?.officialLabel || adj.paperName,
        semester: adj.semester,
        paperType,
        optionalGroup: catMatch?.optionalGroup || '',
        countsForFee: true,
        selected: savedSelection ? savedSelection.has(finalUpper) : true,
        resultStatus: 'Manual',
        grade: '—',
        attempts: 0,
        manualAdjustmentId: adj.id,
        manualAction: 'add',
        manualReason: adj.reason,
        untickReason: savedReasons[finalUpper] || savedReasons[finalCode] || undefined,
      });
    }

    if (arrearPapers.length > 0) {
      arrearPapers.sort((a, b) => {
        if (a.semester !== b.semester) return a.semester - b.semester;
        const semA = a.paperType === 'seminar_clinical' || /-SEM$/i.test(a.paperCode) ? 1 : 0;
        const semB = b.paperType === 'seminar_clinical' || /-SEM$/i.test(b.paperCode) ? 1 : 0;
        if (semA !== semB) return semA - semB;
        return a.paperCode.localeCompare(b.paperCode);
      });
      const selectedPapers = arrearPapers.filter((p) => p.selected !== false);
      const feeCalc = computeSupplementaryFeeDue(selectedPapers, notification.feeSchedule);
      arrears.push({
        studentId: st.id,
        regNo: st.regNo || '',
        admissionNo: st.admissionNo || '',
        regNoPending: !String(st.regNo || '').trim(),
        fullName: st.fullName,
        fatherName: st.fatherName,
        course: courseLabel,
        courseKey,
        notificationProgrammeKey: notifProgKey,
        batch: normBatch,
        studentStatus: st.status,
        kind: 'Supplementary',
        regularSemester: null,
        batchCurrentSemester,
        effectiveSemester: effectiveSemesters[0] ?? null,
        semesterOverridden: overridden,
        semesterOverrideReason: overrideReason,
        isLastChance: Boolean(lastChanceMatch),
        lastChanceNote: lastChanceMatch?.note || '',
        papers: arrearPapers,
        selectedPaperCodes: selectedPapers.map((p) => p.paperCode),
        semesterBreakdown: feeCalc.semesterBreakdown,
        missingOptionalGroups: [],
        registrationId: null,
        registrationStatus: 'Eligible',
        feeDue: feeCalc.totalFee,
        feePaid: 0,
        transactionIds: [],
        receiptNos: [],
        acknowledgementNo: '',
        needsVerification: arrearPapers.some((p) => p.needsVerification),
      });
    }
  }

  const sortCandidates = (list: ExamCandidateItem[]) =>
    list.sort(
      (a, b) =>
        a.course.localeCompare(b.course) ||
        b.batch.localeCompare(a.batch) ||
        (a.regularSemester || 0) - (b.regularSemester || 0) ||
        (a.regNo || a.admissionNo || '').localeCompare(
          b.regNo || b.admissionNo || '',
          undefined,
          { numeric: true },
        ),
    );

  return {
    regular: sortCandidates(regular),
    arrears: sortCandidates(arrears),
  };
}

export function isComponentPaidStatus(status: ExamRegistrationStatus): boolean {
  return status === 'Paid' || status === 'Acknowledged' || status === 'Exempt';
}

const ISO_DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export interface NotificationPaymentWindow {
  applyFrom: string;
  endDate: string;
  isConfigured: boolean;
}

export function computeNotificationPaymentWindow(
  notification: Pick<
    ExamNotificationRecord,
    'applyFrom' | 'lastDateNoFine' | 'lastDateWithFine' | 'feeSchedule'
  >,
): NotificationPaymentWindow {
  const applyFromRaw = String(notification.applyFrom || '').trim();
  const applyFrom = ISO_DATE_ONLY_REGEX.test(applyFromRaw) ? applyFromRaw : '';

  const endCandidates: string[] = [];
  const pushDate = (raw: unknown) => {
    const s = String(raw || '').trim();
    if (ISO_DATE_ONLY_REGEX.test(s)) endCandidates.push(s);
  };
  pushDate(notification.lastDateNoFine);
  pushDate(notification.lastDateWithFine);
  for (const tier of notification.feeSchedule?.lateFeeTiers || []) {
    pushDate(tier.toDate);
  }
  endCandidates.sort();
  const endDate = endCandidates.length > 0 ? endCandidates[endCandidates.length - 1] : '';
  const isConfigured = Boolean(applyFrom && endDate && applyFrom <= endDate);
  return { applyFrom, endDate, isConfigured };
}

export function isDateInPaymentWindow(
  receiptDate: string,
  window: NotificationPaymentWindow,
): boolean {
  if (!window.isConfigured) return false;
  const d = String(receiptDate || '').trim();
  if (!ISO_DATE_ONLY_REGEX.test(d)) return false;
  return d >= window.applyFrom && d <= window.endDate;
}

export function classifyExamFeeReceipt(params: {
  receiptDate: string;
  capture?: ExamFeeCaptureMode | string;
  receivedAt?: string;
  allocatedAmount: number;
  totalAmount: number;
  explicitClassification?: string;
  openWindows: NotificationPaymentWindow[];
}): {
  timingClassification: ExamFeeTimingClassification;
  classification: ExamFeeClassification;
  reason: string;
  inAnyOpenWindow: boolean;
  isOverpaid: boolean;
  unallocatedAmount: number;
} {
  const totalAmount = Math.max(0, Number((Number(params.totalAmount) || 0).toFixed(2)));
  const allocatedAmount = Math.max(0, Number((Number(params.allocatedAmount) || 0).toFixed(2)));
  const unallocatedAmount = Math.max(0, Number((totalAmount - allocatedAmount).toFixed(2)));
  const isOverpaid = allocatedAmount > 0.009 && unallocatedAmount > 0.009;
  const explicit = String(params.explicitClassification || '').trim();

  if (explicit === 'Ignored') {
    return {
      timingClassification: 'Ignored',
      classification: 'Ignored',
      reason: 'Marked Ignored',
      inAnyOpenWindow: false,
      isOverpaid: false,
      unallocatedAmount,
    };
  }

  const receiptDate = String(params.receiptDate || '').trim();
  const inAnyOpenWindow = Boolean(
    ISO_DATE_ONLY_REGEX.test(receiptDate) &&
      params.openWindows.some((w) => isDateInPaymentWindow(receiptDate, w)),
  );

  const capture: ExamFeeCaptureMode =
    String(params.capture || '').toLowerCase() === 'resync' ? 'resync' : 'live';

  let lagDays = 0;
  const receivedDatePart = String(params.receivedAt || '').trim().slice(0, 10);
  if (ISO_DATE_ONLY_REGEX.test(receiptDate) && ISO_DATE_ONLY_REGEX.test(receivedDatePart)) {
    const recMs = Date.parse(`${receiptDate}T00:00:00Z`);
    const recvMs = Date.parse(`${receivedDatePart}T00:00:00Z`);
    if (Number.isFinite(recMs) && Number.isFinite(recvMs)) {
      lagDays = Math.round((recvMs - recMs) / 86400000);
    }
  }
  const isBackfilledTiming = capture === 'resync' || lagDays > 2;

  const timingClassification: ExamFeeTimingClassification = !inAnyOpenWindow
    ? 'Historical'
    : isBackfilledTiming
      ? 'Backfilled'
      : 'Live';

  let classification: ExamFeeClassification;
  let reason: string;
  if (allocatedAmount > 0.009) {
    classification = 'Allocated';
    reason = isOverpaid
      ? `${timingClassification} receipt: ₹${allocatedAmount.toFixed(2)} allocated, ₹${unallocatedAmount.toFixed(2)} overpaid/unallocated`
      : `${timingClassification} receipt allocated`;
  } else if (!inAnyOpenWindow) {
    classification = 'Historical';
    reason = ISO_DATE_ONLY_REGEX.test(receiptDate)
      ? 'Receipt date is outside every open notification payment window'
      : 'Receipt has no valid date inside any open notification payment window';
  } else {
    classification = 'Unallocated';
    reason = `${timingClassification} receipt inside payment window (not yet allocated)`;
  }

  return {
    timingClassification,
    classification,
    reason,
    inAnyOpenWindow,
    isOverpaid,
    unallocatedAmount,
  };
}

export interface StudentAttentionMeta {
  unallocatedSurplusAmount: number;
  hasAckConflict: boolean;
  ackConflictReason: string;
  hasOutOfWindowMatch: boolean;
  hasAllocationConfirmationNeeded?: boolean;
  allocationMismatchReason?: string;
  crossTypeSurplusSuggestions?: CrossTypeSurplusSuggestion[];
  autoIssueBlockedReason?: string;
  readyToIssueReason?: string;
}

export function assembleCombinedCandidates(params: {
  notification: ExamNotificationRecord;
  regular: ExamCandidateItem[];
  arrears: ExamCandidateItem[];
  regAllocatedReceiptsByStudentSem?: Map<string, CandidateAllocatedReceiptItem[]>;
  suppRegHydrationByStudentSem?: Map<
    string,
    {
      registrationId: string | null;
      feePaid: number;
      status: ExamRegistrationStatus;
      transactionIds: string[];
      receiptNos: string[];
      allocatedReceipts?: CandidateAllocatedReceiptItem[];
    }
  >;
  acknowledgementsByStudent?: Map<string, ExamAcknowledgementRecord>;
  voidedAcknowledgementsByStudent?: Map<string, ExamAcknowledgementRecord>;
  studentAttentionMeta?: Map<string, StudentAttentionMeta>;
}): {
  combined: CombinedExamCandidate[];
  regular: ExamCandidateItem[];
  arrears: ExamCandidateItem[];
} {
  const {
    notification,
    regular,
    arrears,
    regAllocatedReceiptsByStudentSem = new Map(),
    suppRegHydrationByStudentSem = new Map(),
    acknowledgementsByStudent = new Map(),
    voidedAcknowledgementsByStudent = new Map(),
    studentAttentionMeta = new Map(),
  } = params;

  const regByStu = new Map<string, ExamCandidateItem[]>();
  for (const r of regular) {
    const list = regByStu.get(r.studentId) || [];
    list.push(r);
    regByStu.set(r.studentId, list);
  }

  const arrByStu = new Map<string, ExamCandidateItem>();
  for (const a of arrears) {
    arrByStu.set(a.studentId, a);
  }

  const allStudentIds = Array.from(new Set([...regByStu.keys(), ...arrByStu.keys()]));
  const combined: CombinedExamCandidate[] = [];
  const combinedByStu = new Map<string, CombinedExamCandidate>();

  for (const studentId of allStudentIds) {
    const regRows = regByStu.get(studentId) || [];
    const arrRow = arrByStu.get(studentId) || null;
    const base = regRows[0] || arrRow!;
    const ack = acknowledgementsByStudent.get(studentId) || null;
    const voidedAck = !ack ? voidedAcknowledgementsByStudent.get(studentId) || null : null;

    const regularComponents: CandidateRegularComponent[] = regRows
      .slice()
      .sort((a, b) => (a.regularSemester || 0) - (b.regularSemester || 0))
      .map((r) => {
        const feeDue = Number(r.feeDue ?? 0);
        const feePaid = Number(r.feePaid || 0);
        const balance = Math.max(0, Number((feeDue - feePaid).toFixed(2)));
        let compStatus: ExamRegistrationStatus = r.registrationStatus;
        if (
          compStatus !== 'Exempt' &&
          compStatus !== 'Withdrawn' &&
          compStatus !== 'Acknowledged'
        ) {
          compStatus =
            feeDue > 0 && feePaid >= feeDue
              ? 'Paid'
              : feePaid > 0
                ? 'Partially Paid'
                : 'Eligible';
        }
        const compSem = r.regularSemester || r.effectiveSemester || 0;
        return {
          semester: compSem,
          papers: r.papers,
          missingOptionalGroups: r.missingOptionalGroups,
          registrationId: r.registrationId,
          feeDue,
          feePaid,
          balance,
          registrationStatus: compStatus,
          transactionIds: r.transactionIds || [],
          receiptNos: r.receiptNos || [],
          allocatedReceipts:
            regAllocatedReceiptsByStudentSem.get(`${studentId}|${compSem}`) || [],
          isLastChance: r.isLastChance,
          lastChanceNote: r.lastChanceNote,
          semesterOverridden: r.semesterOverridden,
          semesterOverrideReason: r.semesterOverrideReason,
          batchCurrentSemester: r.batchCurrentSemester,
        };
      });

    const supplementaryComponents: CandidateSupplementarySemesterComponent[] = [];
    if (arrRow) {
      const sems = Array.from(new Set(arrRow.papers.map((p) => p.semester))).sort((a, b) => a - b);
      for (const sem of sems) {
        const semPapers = arrRow.papers.filter((p) => p.semester === sem);
        const selectedInSem = semPapers.filter((p) => p.selected !== false);
        const calc = computeSupplementaryFeeDue(selectedInSem, notification.feeSchedule);
        const breakdown = calc.semesterBreakdown[0] || null;
        const hyd = suppRegHydrationByStudentSem.get(`${studentId}|${sem}`);
        const feeDue = calc.totalFee;
        const feePaid = Number(hyd?.feePaid ?? 0);
        const balance = Math.max(0, Number((feeDue - feePaid).toFixed(2)));
        let compStatus: ExamRegistrationStatus = hyd?.status || 'Eligible';
        if (
          compStatus !== 'Exempt' &&
          compStatus !== 'Withdrawn' &&
          compStatus !== 'Acknowledged'
        ) {
          if (selectedInSem.length === 0) {
            compStatus = feePaid > 0 ? 'Paid' : 'Exempt';
          } else {
            compStatus =
              feeDue > 0 && feePaid >= feeDue
                ? 'Paid'
                : feePaid > 0
                  ? 'Partially Paid'
                  : 'Eligible';
          }
        }
        supplementaryComponents.push({
          semester: sem,
          papers: semPapers,
          selectedPaperCodes: selectedInSem.map((p) => p.paperCode),
          breakdown,
          registrationId: hyd?.registrationId ?? arrRow.registrationId ?? null,
          feeDue,
          feePaid,
          balance,
          registrationStatus: compStatus,
          transactionIds: hyd?.transactionIds || [],
          receiptNos: hyd?.receiptNos || [],
          allocatedReceipts: hyd?.allocatedReceipts || [],
          needsVerification: semPapers.some((p) => p.needsVerification),
        });
      }
    }

    const totalDue = Number(
      (
        regularComponents.reduce((s, c) => s + c.feeDue, 0) +
        supplementaryComponents.reduce((s, c) => s + c.feeDue, 0)
      ).toFixed(2),
    );
    const totalPaid = Number(
      (
        regularComponents.reduce((s, c) => s + c.feePaid, 0) +
        supplementaryComponents.reduce((s, c) => s + c.feePaid, 0)
      ).toFixed(2),
    );
    const totalBalance = Math.max(0, Number((totalDue - totalPaid).toFixed(2)));

    const activeRegComps = regularComponents.filter((c) => c.registrationStatus !== 'Withdrawn');
    const activeSuppComps = supplementaryComponents.filter(
      (c) =>
        c.registrationStatus !== 'Withdrawn' &&
        (c.selectedPaperCodes.length > 0 || c.feeDue > 0 || c.feePaid > 0),
    );

    const hasRegular = activeRegComps.length > 0;
    const hasSupplementary = activeSuppComps.length > 0;

    const regPaid =
      hasRegular && activeRegComps.every((c) => isComponentPaidStatus(c.registrationStatus));
    const regPending =
      hasRegular && activeRegComps.some((c) => !isComponentPaidStatus(c.registrationStatus));
    const suppPaid =
      hasSupplementary &&
      activeSuppComps.every((c) => isComponentPaidStatus(c.registrationStatus));
    const suppPending =
      hasSupplementary &&
      activeSuppComps.some((c) => !isComponentPaidStatus(c.registrationStatus));

    let pendingBadge: ComponentPendingBadge = null;
    if (regPaid && suppPending) {
      pendingBadge = 'Supplementary pending';
    } else if (suppPaid && regPending) {
      pendingBadge = 'Regular pending';
    } else if (regPending && suppPending) {
      pendingBadge = 'Both pending';
    } else if (totalPaid > 0 && totalBalance > 0) {
      pendingBadge = 'Partially paid';
    }

    const everyActiveCompPaid =
      (!hasRegular || regPaid) && (!hasSupplementary || suppPaid);

    let overallStatus: CombinedExamCandidate['overallStatus'] = 'Not Paid';
    if (everyActiveCompPaid) {
      overallStatus = ack && ack.status === 'Issued' ? 'Acknowledged' : 'Paid';
    } else {
      overallStatus = 'Not Paid';
    }

    const txSet = new Set<string>();
    const recSet = new Set<string>();
    for (const rc of regularComponents) {
      rc.transactionIds.forEach((t) => txSet.add(t));
      rc.receiptNos.forEach((r) => recSet.add(r));
    }
    for (const sc of supplementaryComponents) {
      sc.transactionIds.forEach((t) => txSet.add(t));
      sc.receiptNos.forEach((r) => recSet.add(r));
    }

    const needsVerification =
      supplementaryComponents.some((sc) => sc.needsVerification) ||
      regularComponents.some((rc) => rc.papers.some((p) => p.needsVerification));

    const attMeta = studentAttentionMeta.get(studentId);
    const unallocatedSurplusAmount = Number((attMeta?.unallocatedSurplusAmount || 0).toFixed(2));
    const hasOverpaymentWarning = unallocatedSurplusAmount > 0.009;
    const hasAckConflict = Boolean(attMeta?.hasAckConflict);
    const ackConflictReason = attMeta?.ackConflictReason || '';
    const hasOutOfWindowMatch = Boolean(attMeta?.hasOutOfWindowMatch);
    const hasAllocationConfirmationNeeded = Boolean(attMeta?.hasAllocationConfirmationNeeded);
    const allocationMismatchReason = attMeta?.allocationMismatchReason || '';
    const crossTypeSurplusSuggestions = attMeta?.crossTypeSurplusSuggestions || [];
    const autoIssueBlockedReason = attMeta?.autoIssueBlockedReason || '';
    const readyToIssueReason = attMeta?.readyToIssueReason || '';
    const hasVoidedAckMissingPayment = Boolean(!ack && voidedAck && !everyActiveCompPaid);

    const needsAttentionReasons: string[] = [];
    if (pendingBadge) needsAttentionReasons.push(pendingBadge);
    if (needsVerification) needsAttentionReasons.push('Verify optional paper');
    if (regularComponents.some((rc) => rc.missingOptionalGroups.length > 0)) {
      needsAttentionReasons.push('Missing optional paper choice');
    }
    if (hasAllocationConfirmationNeeded) {
      needsAttentionReasons.push('Allocation needs confirmation');
    }
    if (crossTypeSurplusSuggestions.length > 0) {
      needsAttentionReasons.push(
        crossTypeSurplusSuggestions[0].message || 'Cross-type surplus available',
      );
    }
    if (autoIssueBlockedReason && !ack && !readyToIssueReason) {
      needsAttentionReasons.push(`Not issued automatically: ${autoIssueBlockedReason}`);
    }
    if (hasOverpaymentWarning) {
      needsAttentionReasons.push('Unallocated / Overpaid');
    }
    if (hasAckConflict) {
      needsAttentionReasons.push('Issued Ack Conflict');
    }
    if (hasVoidedAckMissingPayment) {
      needsAttentionReasons.push('Acknowledgement voided - payment missing');
    }
    if (hasOutOfWindowMatch) {
      needsAttentionReasons.push('Out-of-Window Match (Reconcile needed)');
    }
    if (ack?.needsRegNoReissue) {
      needsAttentionReasons.push('Acknowledgement needs Reg No reissue');
    }

    const item: CombinedExamCandidate = {
      studentId,
      regNo: base.regNo || '',
      admissionNo: base.admissionNo || '',
      regNoPending: !String(base.regNo || '').trim(),
      fullName: base.fullName,
      fatherName: base.fatherName,
      course: base.course,
      courseKey: base.courseKey,
      notificationProgrammeKey: (base.notificationProgrammeKey || base.courseKey) as NotificationProgrammeKey,
      batch: base.batch,
      studentStatus: base.studentStatus,
      hasRegular,
      hasSupplementary,
      regularComponents,
      regularComponent: regularComponents[0] || null,
      supplementaryComponents,
      feeDue: totalDue,
      feePaid: totalPaid,
      balance: totalBalance,
      overallStatus,
      pendingBadge,
      needsAttention: needsAttentionReasons.length > 0,
      needsVerification,
      hasOverpaymentWarning,
      unallocatedSurplusAmount,
      hasAckConflict,
      ackConflictReason,
      hasVoidedAckMissingPayment,
      hasOutOfWindowMatch,
      hasAllocationConfirmationNeeded,
      allocationMismatchReason,
      crossTypeSurplusSuggestions,
      autoIssueBlockedReason,
      readyToIssueReason,
      needsAttentionReasons,
      acknowledgement: ack,
      voidedAcknowledgement: voidedAck,
      acknowledgementNo: ack?.acknowledgementNo || '',
      transactionIds: Array.from(txSet),
      receiptNos: Array.from(recSet),
    };

    combined.push(item);
    combinedByStu.set(studentId, item);
  }

  combined.sort(
    (a, b) =>
      a.course.localeCompare(b.course) ||
      b.batch.localeCompare(a.batch) ||
      (a.regNo || a.admissionNo || '').localeCompare(
        b.regNo || b.admissionNo || '',
        undefined,
        { numeric: true },
      ),
  );

  // Enrich legacy Regular & Supplementary tab lists with cross-references & combined status
  const enrichedRegular = regular.map((r) => {
    const comb = combinedByStu.get(r.studentId);
    if (!comb) return r;
    const suppParts = comb.supplementaryComponents.map((sc) => {
      const cnt = sc.selectedPaperCodes.length || sc.papers.length;
      return `Sem ${sc.semester}, ${cnt} paper${cnt === 1 ? '' : 's'}`;
    });
    return {
      ...r,
      alsoSupplementarySummary:
        suppParts.length > 0 ? `Also Supplementary: ${suppParts.join('; ')}` : undefined,
      combinedFeeDue: comb.feeDue,
      combinedFeePaid: comb.feePaid,
      combinedDisplayStatus: comb.overallStatus,
      pendingBadge: comb.pendingBadge,
      combinedAcknowledgementNo: comb.acknowledgementNo,
      needsVerification: comb.needsVerification,
      hasOverpaymentWarning: comb.hasOverpaymentWarning,
      unallocatedSurplusAmount: comb.unallocatedSurplusAmount,
      hasAckConflict: comb.hasAckConflict,
      ackConflictReason: comb.ackConflictReason,
      hasVoidedAckMissingPayment: comb.hasVoidedAckMissingPayment,
      hasOutOfWindowMatch: comb.hasOutOfWindowMatch,
      hasAllocationConfirmationNeeded: comb.hasAllocationConfirmationNeeded,
      allocationMismatchReason: comb.allocationMismatchReason,
      crossTypeSurplusSuggestions: comb.crossTypeSurplusSuggestions,
      autoIssueBlockedReason: comb.autoIssueBlockedReason,
      readyToIssueReason: comb.readyToIssueReason,
      needsAttentionReasons: comb.needsAttentionReasons,
    };
  });

  const enrichedArrears = arrears.map((a) => {
    const comb = combinedByStu.get(a.studentId);
    if (!comb) return a;
    const regSems = comb.regularComponents.map((rc) => `Sem ${rc.semester}`);
    const totalSuppPaid = Number(
      comb.supplementaryComponents.reduce((s, c) => s + c.feePaid, 0).toFixed(2),
    );
    const activeSuppComps = comb.supplementaryComponents.filter(
      (c) => c.selectedPaperCodes.length > 0 || c.feeDue > 0 || c.feePaid > 0,
    );
    const suppAllPaid =
      activeSuppComps.length > 0 &&
      activeSuppComps.every((c) => isComponentPaidStatus(c.registrationStatus));
    const suppStatus: ExamRegistrationStatus =
      comb.acknowledgement &&
      (!comb.acknowledgement.isPartial || suppAllPaid)
        ? 'Acknowledged'
        : activeSuppComps.length > 0 &&
            activeSuppComps.every((c) => c.registrationStatus === 'Exempt')
          ? 'Exempt'
          : suppAllPaid
            ? 'Paid'
            : totalSuppPaid > 0
              ? 'Partially Paid'
              : 'Eligible';

    return {
      ...a,
      feePaid: totalSuppPaid,
      registrationStatus: suppStatus,
      acknowledgementNo: comb.acknowledgement?.acknowledgementNo || '',
      transactionIds: Array.from(
        new Set(comb.supplementaryComponents.flatMap((sc) => sc.transactionIds)),
      ),
      receiptNos: Array.from(
        new Set(comb.supplementaryComponents.flatMap((sc) => sc.receiptNos)),
      ),
      alsoRegularSummary:
        regSems.length > 0 ? `Also Regular: ${regSems.join(', ')}` : undefined,
      combinedFeeDue: comb.feeDue,
      combinedFeePaid: comb.feePaid,
      combinedDisplayStatus: comb.overallStatus,
      pendingBadge: comb.pendingBadge,
      combinedAcknowledgementNo: comb.acknowledgementNo,
      needsVerification: comb.needsVerification,
      hasOverpaymentWarning: comb.hasOverpaymentWarning,
      unallocatedSurplusAmount: comb.unallocatedSurplusAmount,
      hasAckConflict: comb.hasAckConflict,
      ackConflictReason: comb.ackConflictReason,
      hasVoidedAckMissingPayment: comb.hasVoidedAckMissingPayment,
      hasOutOfWindowMatch: comb.hasOutOfWindowMatch,
      hasAllocationConfirmationNeeded: comb.hasAllocationConfirmationNeeded,
      allocationMismatchReason: comb.allocationMismatchReason,
      crossTypeSurplusSuggestions: comb.crossTypeSurplusSuggestions,
      autoIssueBlockedReason: comb.autoIssueBlockedReason,
      readyToIssueReason: comb.readyToIssueReason,
      needsAttentionReasons: comb.needsAttentionReasons,
    };
  });

  return {
    combined,
    regular: enrichedRegular,
    arrears: enrichedArrears,
  };
}

export function buildNotificationPreview(params: {
  semestersByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
  extraSupplementaryByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
  lastChanceRules?: LastChanceRule[];
  sessionLabel?: string;
  examStartDate?: string;
  students: StudentRecord[];
  results: PaperResultRecord[];
  catalog: PaperCatalogRecord[];
  batchProgress: BatchSemesterProgressRecord[];
  optionalChoices: StudentOptionalChoiceRecord[];
  semesterOverrides: StudentSemesterOverrideRecord[];
  arrearAdjustments: StudentArrearAdjustmentRecord[];
  readmissionHistory?: ReadmissionChainInput[];
}): ExamNotificationPreviewResponse {
  const {
    semestersByProgramme,
    extraSupplementaryByProgramme,
    lastChanceRules = [],
    sessionLabel = '',
    examStartDate = '',
    students,
    results,
    catalog,
    batchProgress,
    optionalChoices,
    semesterOverrides,
    arrearAdjustments,
    readmissionHistory = [],
  } = params;

  const syntheticNotif: ExamNotificationRecord = {
    id: '__preview__',
    reference: '',
    title: 'Preview',
    sessionLabel,
    semestersByProgramme,
    extraSupplementaryByProgramme,
    maxArrearYears: 0,
    maxArrearAttempts: 0,
    startDate: '',
    lastDateNoFine: '',
    lastDateWithFine: '',
    examStartDate,
    status: 'draft',
    batchesAdvancedAt: '',
    sourceFileName: '',
    sourceMimeType: '',
    sourceFileSize: 0,
    hasFileCopy: false,
    feeSchedule: null,
    lastChanceRules,
    createdBy: '',
    createdAt: '',
    updatedAt: '',
  };

  const { regular, arrears } = buildCandidateListsForNotification({
    notification: syntheticNotif,
    students,
    results,
    catalog,
    batchProgress,
    optionalChoices,
    semesterOverrides,
    arrearAdjustments,
  });

  const referenceDate = parseNotificationReferenceDate(examStartDate, sessionLabel);
  const detected = detectStudentAndBatchSemesters({
    students,
    results,
    readmissionHistory,
    batchProgress,
    lastChanceRules,
    referenceDate,
  });
  const bpByCourseBatch = new Map<string, BatchSemesterProgressRecord>();
  for (const bp of batchProgress) {
    bpByCourseBatch.set(`${bp.courseKey}|${bp.batch}`, bp);
  }
  const detectedBatches = detected.batches.map((b) => {
    const bp = bpByCourseBatch.get(`${b.courseKey}|${b.batch}`);
    const regCount = regular.filter(
      (c) => (c.notificationProgrammeKey || c.courseKey) === b.notificationProgrammeKey && c.batch === b.batch,
    ).length;
    const arrCount = arrears.filter(
      (c) => (c.notificationProgrammeKey || c.courseKey) === b.notificationProgrammeKey && c.batch === b.batch,
    ).length;
    return {
      ...b,
      configuredSemester: bp ? bp.currentSemester : b.majoritySemester,
      additionalSemesters: bp?.additionalSemesters || [],
      confirmed: bp ? bp.confirmed : b.confirmed,
      regularCandidateCount: regCount,
      arrearCandidateCount: arrCount,
    };
  });

  const programmeList: Array<{ key: NotificationProgrammeKey; label: string }> = [
    { key: 'BALLB', label: 'B.A. LL.B. (5-Year)' },
    { key: 'LLB', label: 'LL.B. (3-Year)' },
  ];

  const targets: ExamNotificationPreviewTarget[] = [];
  for (const { key: progKey, label: programme } of programmeList) {
    const regSems = semestersByProgramme[progKey] || [];
    const extraSems = (extraSupplementaryByProgramme[progKey] || []).filter(
      (s) => !regSems.includes(s),
    );
    const allSems = Array.from(new Set([...regSems, ...extraSems])).sort((a, b) => a - b);

    for (const sem of allSems) {
      const isExtraSupplementary = !regSems.includes(sem);
      const regMatches = regular.filter(
        (c) => (c.notificationProgrammeKey || c.courseKey) === progKey && c.regularSemester === sem,
      );
      const matchedBatches = Array.from(new Set(regMatches.map((c) => c.batch))).sort();
      const arrearMatches = arrears.filter(
        (c) =>
          (c.notificationProgrammeKey || c.courseKey) === progKey &&
          c.papers.some((p) => p.semester === sem && p.selected !== false),
      );
      const batchWarnings = detectedBatches
        .filter(
          (b) =>
            b.notificationProgrammeKey === progKey &&
            (matchedBatches.includes(b.batch) || b.majoritySemester === sem),
        )
        .flatMap((b) => b.warnings.map((w) => `${b.batch}: ${w}`));
      if (
        !isExtraSupplementary &&
        regMatches.length === 0 &&
        detectedBatches.some((b) => b.notificationProgrammeKey === progKey)
      ) {
        batchWarnings.push(`No active Regular batch auto-detected at Sem ${sem}`);
      }
      targets.push({
        programme,
        courseKey: progKey,
        semester: sem,
        isExtraSupplementary,
        matchedBatches,
        regularCount: regMatches.length,
        arrearCount: arrearMatches.length,
        warnings: batchWarnings,
      });
    }
  }

  const warningsCount =
    targets.reduce((acc, t) => acc + (t.warnings?.length || 0), 0) +
    detectedBatches.filter((b) => b.outliers.length > 0 || b.noResultsStudents.length > 0).length;

  return {
    targets,
    totalRegularRegistrations: regular.length,
    totalArrearCandidates: arrears.length,
    unconfirmedBatchCount: batchProgress.filter((b) => !b.confirmed && b.currentSemester > 0).length,
    detectedBatches,
    warningsCount,
  };
}
