import type {
  NotificationProgrammeKey,
  PaperResultRecord,
  ResultStatus,
} from '../types/academic';

export type CourseKey = 'LLB' | 'BALLB';
export type GradeScale = 'new' | 'old';
export type AttemptMode = 'Regular' | 'Supplementary' | 'Revaluation';

export interface CatalogPaperSpec {
  name: string;
  ext: number;
  int: number;
  credits: number;
}

export interface CourseCatalogSpec {
  label: string;
  programme: 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)';
  classes: Array<[number, string]>;
  sems: CatalogPaperSpec[][];
}

export interface AknuIncomingRow {
  semester: number | null;
  subjectName: string;
  order: number | null;
  grade: string;
  session: string;
  title: string;
  group: string;
  date: string;
  credits?: number | null;
}

export interface CohortProgressInfo {
  cohortKey: string;
  courseKey: CourseKey;
  batch: string;
  completedSemester: number;
  publishedSemesters: number[];
  studentCount: number;
}

export interface DecodedRegNo {
  valid: boolean;
  regNo: string;
  batchYear: string;
  batchLabel: string;
  collegeCode: string;
  course: CourseKey | null;
  courseDisplay: 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)' | '';
  serialNo: string;
  summary: string;
}

const T = (name: string): CatalogPaperSpec => ({ name, ext: 75, int: 25, credits: 6 });
const SEMINAR: CatalogPaperSpec = {
  name: 'Seminar & Clinical Legal Education',
  ext: 0,
  int: 100,
  credits: 2,
};
const PT1: CatalogPaperSpec = {
  name: 'Practical Training-I (Drafting, Pleading and Conveyancing)',
  ext: 0,
  int: 100,
  credits: 3,
};
const PT2: CatalogPaperSpec = {
  name: 'Practical Training-II (Professional Ethics and Professional Accounting System)',
  ext: 50,
  int: 50,
  credits: 3,
};
const PT3: CatalogPaperSpec = {
  name: 'Practical Training-III (Alternate Dispute Resolution)',
  ext: 50,
  int: 50,
  credits: 3,
};
const PT4: CatalogPaperSpec = {
  name: 'Practical Training-IV (Moot Court Exercise and Internship)',
  ext: 0,
  int: 100,
  credits: 3,
};

const S3_COMMON: CatalogPaperSpec[] = [
  T('Property Laws including Transfer of Property Act and Easements Act'),
  T('Labour and Industrial Law-I'),
  T('Company Law'),
  T('Administrative Law'),
  T('Interpretation of Statutes and Principles of Legislation'),
  SEMINAR,
];

const S4_COMMON: CatalogPaperSpec[] = [
  T('Labour and Industrial Law-II'),
  T('Public International Law'),
  T('Principles of Taxation Law'),
  T('Intellectual Property Rights Litigation'),
  T('Land Laws /or/ Investment Law (Optional)'),
  SEMINAR,
];

const S5_COMMON: CatalogPaperSpec[] = [
  T('Civil Procedure Code and Limitation Act'),
  T('Law of Crimes-II (Bharatiya Nagarika Suraksha Sanhita, Juvenile Justice Act and Probation of Offenders Act)'),
  T('Law of Evidence (Bharatiya Sakshya Adhiniyam)'),
  T('Insurance Law'),
  T('Media Law including Right to Information /or/ International Human Rights (Optional)'),
  SEMINAR,
];

const LAST_COMMON: CatalogPaperSpec[] = [
  PT1,
  PT2,
  PT3,
  PT4,
  T('Penology and Victimology /or/ Women and Criminal Law (Optional)'),
  SEMINAR,
];

export const AKNU_CATALOG: Record<CourseKey, CourseCatalogSpec> = {
  LLB: {
    label: 'LL.B. (3 Years, 6 Semesters)',
    programme: 'LL.B. (3-Year)',
    classes: [
      [7, 'Distinction'],
      [6, 'First Class'],
      [5, 'Second Class'],
      [4, 'Pass'],
    ],
    sems: [
      [
        T('Law of Contracts-I (General Principles of Contract (Secs 1 to 75) including Specific Relief Act)'),
        T('Constitutional Law-I'),
        T('Law of Torts including M.V. Act and Consumer Law'),
        T('Law of Crimes-I (Bharatiya Nyaya Sanhita)'),
        T('Family Law-I (Family Relations)'),
        SEMINAR,
      ],
      [
        T('Law of Contracts-II (Special Contracts)'),
        T('Constitutional Law-II'),
        T('Environmental Law'),
        T('Jurisprudence'),
        T('Family Law-II (Succession Law)'),
        SEMINAR,
      ],
      S3_COMMON,
      S4_COMMON,
      S5_COMMON,
      LAST_COMMON,
    ],
  },
  BALLB: {
    label: 'B.A. LL.B. (5 Years, 10 Semesters)',
    programme: 'B.A. LL.B. (5-Year)',
    classes: [
      [7, 'Distinction'],
      [6, 'First Class'],
      [5, 'Second Class'],
      [4, 'Pass'],
    ],
    sems: [
      [
        T('General English-I'),
        T('Political Science-I (Principles of Political Science Theory and Organization)'),
        T('Economics-I (General Principles of Economics)'),
        T('Law of Contracts-I (General Principles of Contract (Secs 1 to 75) including Specific Relief Act)'),
        SEMINAR,
      ],
      [
        T('General English-II'),
        T('Political Science-II (Foundations of Political Obligations)'),
        T('Sociology-I (General Principles of Sociology)'),
        T('Law of Contracts-II (Special Contracts)'),
        SEMINAR,
      ],
      [
        T('Political Science-III (Indian Political Thought)'),
        T('Economics-II (Indian Economic Policy)'),
        T('Law of Torts including M.V. Act and Consumer Law'),
        T('Constitutional Law-I'),
        SEMINAR,
      ],
      [
        T('Political Science-IV (Principles of Public Administration)'),
        T('Sociology-II (Sociology Theories)'),
        T('Constitutional Law-II'),
        T('Law of Crimes-I (Bharatiya Nyaya Sanhita)'),
        SEMINAR,
      ],
      [
        T('Political Science-V (International Relations and Organization)'),
        T('Economics-III (Money, Banking and Fiscal Policy)'),
        T('Family Law-I (Family Relations)'),
        T('Environmental Law'),
        T('History of Courts, Legislatures and Legal Profession in India'),
        SEMINAR,
      ],
      [
        T('Political Science-VI (Local Self Government)'),
        T('Sociology-III (Rural, Urban and Tribal Sociology of India)'),
        T('Family Law-II (Succession)'),
        T('Jurisprudence'),
        T('Local Legal Language (Introduction of Law in Telugu)'),
        SEMINAR,
      ],
      S3_COMMON,
      S4_COMMON,
      S5_COMMON,
      LAST_COMMON,
    ],
  },
};

export const AKNU_RULES: string[] = [
  'Theory papers: 75 external (semester-end) + 25 internal (two tests 15, assignment 5, attendance 5). Practical papers follow syllabus weights.',
  'Pass mark is 40% of the paper (40 out of 100). Below 40 is grade F. Absent (AB / ABS) counts as Fail.',
  'Credits: 6 per theory paper, 2 for Seminar & Clinical Legal Education, 3 for each Practical Training paper (PT-I to PT-IV).',
  'SGPA = sum of (credits × grade point) / sum of credits for the semester. CGPA is computed across all semesters, and Percentage = CGPA × 10.',
  'Grading (w.e.f. 2024–25): O (91–100, 10 pts), A (81–90, 9 pts), B (71–80, 8 pts), C (61–70, 7 pts), D (51–60, 6 pts), E (40–50, 5 pts), F (<40, 0 pts).',
  'Degree Classification: Distinction (CGPA ≥ 7.00, all papers cleared), First Class (6.00–6.99), Second Class (5.00–5.99), Pass (4.00–4.99).',
];

export const AKNU_READMISSION_NOTES: string[] = [
  'AKNU Rule 3 (Attendance & Examination): Students who discontinue before completing a semester or fail to put in required attendance are marked Discontinued until formally readmitted.',
  'AKNU Rule 9 Clarification (6 June 2023): A student is eligible for promotion to the next semester if they registered and appeared for at least one paper in the current semester examinations.',
  'Break of Study / Readmission: Students with an approved AKNU CDC Readmission Order resume into their continuing cohort starting from the target semester while retaining original batch lineage.',
  'Transfer-In / Transfer-Out: College transfers recorded via AKNU CDC Transfer Orders update continuing cohort, status, and original college details automatically.',
];

export const DISCONTINUATION_REASONS: string[] = [
  'Discontinued — Not appeared in regular semester exams (AKNU Rule 3 / Rule 9)',
  'Discontinued — Long absence / attendance shortage',
  'Discontinued — Break of study (awaiting AKNU readmission)',
  'Discontinued — Transferred out to another institution',
  'Discontinued — Voluntary withdrawal / personal reasons',
  'Discontinued — Fee non-payment',
];

export const STUDENT_FORM_ORDER = [
  'regNo',
  'admissionNo',
  'course',
  'batch',
  'lawcetHallTicket',
  'lawcetRank',
  'fullName',
  'gender',
  'dob',
  'aadhaarMasked',
  'aadhaarName',
  'identificationMarks',
  'apaarId',
  'bloodGroup',
  'caste',
  'subCaste',
  'scholarship',
  'admissionCategory',
  'specialCategory',
  'fatherName',
  'motherName',
  'parentMobile',
  'occupation',
  'degreeCourseName',
  'degreeBranch',
  'degreeHallTicket',
  'degreeCgpaPercentage',
  'degreePassedYearMonth',
  'degreeCollegeName',
  'degreeUniversity',
  'interBoardName',
  'interOtherBoardName',
  'interHallTicket',
  'interMarks',
  'interPassedYearMonth',
  'interInstitution',
  'sscBoardName',
  'sscOtherBoardName',
  'sscHallTicket',
  'sscGpa',
  'sscPassedYearMonth',
  'sscSchool',
  'mobile',
  'alternateMobile',
  'email',
  'doorNo',
  'street',
  'areaLocation',
  'villageTown',
  'mandal',
  'district',
  'state',
  'pinCode',
] as const;

export type StudentFormField = (typeof STUDENT_FORM_ORDER)[number];

export const STUDENT_FORM_HEADERS: Record<StudentFormField, string> = {
  regNo: 'Register Number',
  admissionNo: 'Admission Number',
  course: 'COURSE',
  batch: 'Batch',
  lawcetHallTicket: 'AP LAWCET HALL TICKET NUMBER',
  lawcetRank: 'AP LAWCET RANK',
  fullName: 'FULL NAME AS PER SSC (IN CAPITAL LETTERS)',
  gender: 'GENDER',
  dob: 'DATE OF BIRTH (DD/MM/YYYY)',
  aadhaarMasked: 'AADHAAR NUMBER',
  aadhaarName: 'NAME AS PER AADHAAR CARD',
  identificationMarks: 'IDENTIFICATION MARKS (Moles as per SSC)',
  apaarId: 'APAAR ID',
  bloodGroup: 'BLOOD GROUP',
  caste: 'CASTE',
  subCaste: 'SUB-CASTE',
  scholarship: 'ELIGIBLE FOR SCHOLARSHIP? (Yes/No)',
  admissionCategory: 'ADMISSION QUOTA',
  specialCategory: 'SPECIAL CATEGORY',
  fatherName: 'FATHER’S NAME AS PER APPLICANT’S SSC/10TH BOARD',
  motherName: 'MOTHER’S NAME AS PER APPLICANT’S SSC/10TH BOARD',
  parentMobile: 'PARENT MOBILE NUMBER',
  occupation: 'PARENT OCCUPATION',
  degreeCourseName: 'NAME OF THE DEGREE COURSE',
  degreeBranch: 'DEGREE BRANCH/ SPECIALIZATION',
  degreeHallTicket: 'DEGREE HALL TICKET NUMBER',
  degreeCgpaPercentage: 'DEGREE CGPA / PERCENTAGE',
  degreePassedYearMonth: 'DEGREE PASSED OUT YEAR & MONTH',
  degreeCollegeName: 'DEGREE COLLEGE NAME',
  degreeUniversity: 'NAME OF THE UNIVERSITY',
  interBoardName: 'INTERMEDIATE/DIPLOMA BOARD NAME',
  interOtherBoardName: 'INTERMEDIATE/DIPLOMA OTHER BOARD NAME',
  interHallTicket: 'INTERMEDIATE/DIPLOMA HALL TICKET NUMBER',
  interMarks: 'INTERMEDIATE/DIPLOMA CGPA / MARKS',
  interPassedYearMonth: 'INTERMEDIATE/DIPLOMA PASSED OUT YEAR & MONTH',
  interInstitution: 'INTERMEDIATE/DIPLOMA COLLEGE NAME',
  sscBoardName: '10TH/SSC BOARD NAME',
  sscOtherBoardName: '10TH/SSC OTHER BOARD NAME',
  sscHallTicket: '10TH/SSC HALL TICKET NUMBER',
  sscGpa: '10TH/SSC CGPA / MARKS',
  sscPassedYearMonth: '10TH/SSC PASSED OUT YEAR & MONTH',
  sscSchool: '10TH/SSC SCHOOL NAME',
  mobile: 'MOBILE NUMBER',
  alternateMobile: 'ALTERNATE MOBILE NUMBER / WHATSAPP NUMBER',
  email: 'EMAIL ID',
  doorNo: 'Door No',
  street: 'Street',
  areaLocation: 'Area/Location',
  villageTown: 'Village/Town',
  mandal: 'Mandal',
  district: 'District',
  state: 'State',
  pinCode: 'PIN Code',
};

export const STUDENT_HEADER_RULES: Array<[string, RegExp]> = [
  ['lawcetHallTicket', /^(ap)?lawcethallticket/],
  ['lawcetRank', /lawcetrank/],
  ['regNo', /^(registernumber|registrationno|registrationnumber|regno|regnumber|regdno|regdnumber|universityregisternumber|rollno|reg)$/],
  ['fullName', /^(fullnameasperssc.*|students?name|nameofthestudent|candidatename|fullname|name)$/],
  ['admissionNo', /^admission(no|number)/],
  ['gender', /^(gender|sex)$/],
  ['dob', /^(dateofbirth|dob)/],
  ['aadhaarName', /^(nameasperaa?dhaa?r|aa?dhaa?rname)/],
  ['aadhaarMasked', /^(aadhaar|aadhar)/],
  ['identificationMarks', /^(identificationmar|idmarks)/],
  ['apaarId', /^apaar/],
  ['bloodGroup', /^bloodgroup/],
  ['subCaste', /^subcaste/],
  ['caste', /^caste$/],
  ['scholarship', /^(eligibleforscholarship|scholarship)/],
  ['admissionCategory', /^(admissioncategory|admissionquota|quota)/],
  ['specialCategory', /^specialcategory/],
  ['fatherName', /^fathers?name/],
  ['motherName', /^mothers?name/],
  ['parentMobile', /^(parentmobile|parentphone)/],
  ['occupation', /^(parentoccupation|occupation)/],
  ['course', /^(course|coursename|programme|program)$/],
  ['batch', /^(batch|academicyear|admissionyear)$/],
  ['degreeCourseName', /^nameofthedegreecourse|^degreecourse/],
  ['degreeBranch', /^degreebranch/],
  ['degreeHallTicket', /^degreehallticket/],
  ['degreeCgpaPercentage', /^degreecgpa/],
  ['degreePassedYearMonth', /^degreepassedout/],
  ['degreeCollegeName', /^degreecollege/],
  ['degreeUniversity', /^(nameoftheuniversity|degreeuniversity)/],
  ['interBoardName', /^(intermediatediplomaboardname|boardname)$/],
  ['interOtherBoardName', /^(intermediatediplomaotherboardname|ifother)/],
  ['interHallTicket', /^intermediatediplomahallticket/],
  ['interMarks', /^intermediatediploma(cgpa|marks)/],
  ['interPassedYearMonth', /^intermediatediplomapassedout/],
  ['interInstitution', /^intermediatediplomacollege/],
  ['sscBoardName', /^(10thsscboardname|nameoftheboard)$/],
  ['sscOtherBoardName', /^(10thsscotherboardname|otherthanap)/],
  ['sscHallTicket', /^10thsschallticket/],
  ['sscGpa', /^10thssc(cgpa|gpa|marks)/],
  ['sscPassedYearMonth', /^10thsscpassedout/],
  ['sscSchool', /^10thsscschool/],
  ['mobile', /^(mobilenumber|mobileno|phone|mobile)$/],
  ['alternateMobile', /^alternatemobile/],
  ['email', /^(emailid|email|formemail)/],
  ['doorNo', /^doorno/],
  ['street', /^street/],
  ['areaLocation', /^area/],
  ['villageTown', /^villagetown/],
  ['mandal', /^mandal/],
  ['district', /^district/],
  ['state', /^state$/],
  ['pinCode', /^pincode|^pin$/],
];

export function normKey(v: unknown): string {
  return String(v ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

const GRADES_NEW: Array<[number, string, number]> = [
  [91, 'O', 10],
  [81, 'A', 9],
  [71, 'B', 8],
  [61, 'C', 7],
  [51, 'D', 6],
  [40, 'E', 5],
];

const GRADES_OLD: Array<[string, number, number]> = [
  ['O', 10, 95],
  ['A+', 9, 85],
  ['A', 8, 75],
  ['B+', 7, 65],
  ['B', 6, 58],
  ['C', 5, 50],
  ['P', 4, 42],
];

export function decodeRegNo(rawRegNo: string): DecodedRegNo {
  const regNo = String(rawRegNo || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
  const m = /^(\d{2})(\d{3})(\d{2})(\d{3,6})$/.exec(regNo);
  if (!m) {
    return {
      valid: false,
      regNo,
      batchYear: '',
      batchLabel: '',
      collegeCode: '',
      course: null,
      courseDisplay: '',
      serialNo: '',
      summary: '',
    };
  }
  const batchYear = `20${m[1]}`;
  const collegeCode = m[2];
  const courseCode = m[3];
  const serialNo = m[4];
  const course: CourseKey | null =
    courseCode === '97' ? 'LLB' : courseCode === '96' ? 'BALLB' : null;
  const courseDisplay: DecodedRegNo['courseDisplay'] =
    course === 'LLB'
      ? 'LL.B. (3-Year)'
      : course === 'BALLB'
        ? 'B.A. LL.B. (5-Year)'
        : '';
  const startY = Number(batchYear);
  const span = course === 'BALLB' ? 5 : 3;
  const endTwo = String((startY + span) % 100).padStart(2, '0');
  const batchLabel = course ? `${startY}–${endTwo}` : '';
  const summaryParts = [
    batchLabel ? `Batch ${batchLabel}` : `${batchYear} intake`,
    courseDisplay || `Course ${courseCode}`,
    `Col ${collegeCode}`,
    `#${parseInt(serialNo, 10) || serialNo}`,
  ];
  return {
    valid: true,
    regNo,
    batchYear,
    batchLabel,
    collegeCode,
    course,
    courseDisplay,
    serialNo,
    summary: summaryParts.join(' · '),
  };
}

export function courseKeyOf(
  course?: string | null,
  regNo?: string | null,
): CourseKey {
  const c = String(course || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (c.includes('BALLB') || c.includes('BBALLB') || c.includes('5Y') || c.includes('FIVE')) {
    return 'BALLB';
  }
  if (c.includes('LLB') || c.includes('3Y') || c.includes('THREE')) {
    return 'LLB';
  }
  if (regNo) {
    const decoded = decodeRegNo(regNo);
    if (decoded.course) return decoded.course;
  }
  return 'LLB';
}

export function notificationProgrammeKeyOf(
  course?: string | null,
  regNo?: string | null,
): NotificationProgrammeKey {
  const c = String(course || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (c.includes('BALLB') || c.includes('BBALLB') || c.includes('5Y') || c.includes('FIVE')) {
    return 'BALLB';
  }
  if (c.includes('LLB') || c.includes('3Y') || c.includes('THREE')) return 'LLB';
  if (regNo) {
    const decoded = decodeRegNo(regNo);
    if (decoded.course === 'BALLB') return 'BALLB';
  }
  return 'LLB';
}

export function normProgramme(
  course?: string | null,
  regNo?: string | null,
): string {
  const raw = String(course || '').trim();
  const c = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c.includes('BALLB') || c.includes('BBALLB') || c.includes('5Y') || c.includes('FIVE')) {
    return 'B.A. LL.B. (5-Year)';
  }
  if (c.includes('LLB') || c.includes('3Y') || c.includes('THREE')) {
    return 'LL.B. (3-Year)';
  }
  if (regNo) {
    const decoded = decodeRegNo(regNo);
    if (decoded.courseDisplay) return decoded.courseDisplay;
  }
  return raw || 'LL.B. (3-Year)';
}

export function totalSemestersForCourse(
  course?: string | null,
  regNo?: string | null,
): number {
  return courseKeyOf(course, regNo) === 'BALLB' ? 10 : 6;
}

export function parseBatchSpan(
  rawBatch?: string | null,
): { startYear: number; endYear: number } | null {
  const clean = String(rawBatch || '').trim();
  if (!clean) return null;
  const m = /^(20\d{2})\s*[-–—/]\s*(\d{2,4})$/.exec(clean);
  if (!m) return null;
  const startYear = Number(m[1]);
  const rawEnd = m[2];
  const endYear =
    rawEnd.length === 4
      ? Number(rawEnd)
      : Math.floor(startYear / 100) * 100 + Number(rawEnd);
  if (!Number.isFinite(startYear) || !Number.isFinite(endYear) || endYear <= startYear) {
    return null;
  }
  return { startYear, endYear };
}

export function formatBatchForStartYear(
  startYear: number,
  course?: string | null,
): string {
  const span = courseKeyOf(course) === 'BALLB' ? 5 : 3;
  const endTwo = String((startYear + span) % 100).padStart(2, '0');
  return `${startYear}–${endTwo}`;
}

export function batchIntakeLabel(batch: string): string {
  const parsed = parseBatchSpan(batch);
  if (parsed) return String(parsed.startYear);
  const m = /(20\d{2})/.exec(String(batch || ''));
  return m ? m[1] : String(batch || '').trim();
}

export function defaultBatchForCourse(course?: string | null): string {
  const now = new Date();
  const startYear = now.getMonth() >= 5 ? now.getFullYear() : now.getFullYear() - 1;
  return formatBatchForStartYear(startYear, course);
}

export function isBatchValidForCourse(a: string, b: string): boolean {
  const first = String(a || '').trim();
  const second = String(b || '').trim();
  const firstIsBatch = /^20\d{2}\s*[-–—/]\s*\d{2,4}$/.test(first);
  const secondIsBatch = /^20\d{2}\s*[-–—/]\s*\d{2,4}$/.test(second);
  const batchStr = firstIsBatch ? first : secondIsBatch ? second : first;
  const courseStr = firstIsBatch ? second : secondIsBatch ? first : second;
  const parsed = parseBatchSpan(batchStr);
  if (!parsed) return false;
  const expectedSpan = courseKeyOf(courseStr) === 'BALLB' ? 5 : 3;
  return parsed.endYear - parsed.startYear === expectedSpan;
}

export function generateBatchOptions(existing: string[] = []): string[] {
  const set = new Set<string>();
  for (const b of existing) {
    const t = String(b || '').trim();
    if (t) set.add(t);
  }
  const nowYear = new Date().getFullYear();
  for (let y = nowYear; y >= 2018; y--) {
    set.add(formatBatchForStartYear(y, 'LLB'));
    set.add(formatBatchForStartYear(y, 'BALLB'));
  }
  return Array.from(set).sort((a, b) => b.localeCompare(a));
}

export function generateBatchOptionsForCourse(
  course: string,
  existing: string[] = [],
): string[] {
  const cKey = courseKeyOf(course);
  const set = new Set<string>();
  for (const b of existing) {
    const t = String(b || '').trim();
    if (t && (!parseBatchSpan(t) || isBatchValidForCourse(t, cKey))) {
      set.add(t);
    }
  }
  const nowYear = new Date().getFullYear();
  for (let y = nowYear; y >= 2018; y--) {
    set.add(formatBatchForStartYear(y, cKey));
  }
  return Array.from(set).sort((a, b) => b.localeCompare(a));
}

export function currentAcademicSession(): string {
  const now = new Date();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[now.getMonth()]} ${now.getFullYear()}`;
}

export function canonicalCohortKey(
  course: string,
  batch: string,
  regNo?: string,
): string {
  const cKey = courseKeyOf(course, regNo);
  const parsed = parseBatchSpan(batch);
  const normBatch = parsed
    ? formatBatchForStartYear(parsed.startYear, cKey)
    : decodeRegNo(regNo || '').batchLabel || String(batch || '').trim();
  if (!normBatch) return '';
  return `${cKey}|${normBatch}`;
}

export function extractPaperNoFromCode(paperCode: string): number | null {
  const s = String(paperCode || '').trim().toUpperCase();
  if (!s) return null;
  // Matches e.g. BA401 -> 1, BL103 -> 3, P4 -> 4, LLB-S5-02 -> 2
  const m1 = /[A-Z]{2}\d{1,2}(\d{2})$/.exec(s);
  if (m1) return Number(m1[1]) || null;
  const m2 = /-0?(\d+)$/.exec(s);
  if (m2) return Number(m2[1]) || null;
  const m3 = /^P(\d+)$/.exec(s);
  if (m3) return Number(m3[1]) || null;
  if (/SEM/i.test(s)) return 6;
  return null;
}

const STOP_WORDS = new Set(['principles', 'including', 'general', 'paper']);

function wordTokens(s: string): string[] {
  return (String(s || '').toLowerCase().match(/[a-z]{4,}/g) || []).filter(
    (w) => !STOP_WORDS.has(w),
  );
}

export function findCatalogPaper(
  courseKey: CourseKey,
  sem: number,
  name?: string | null,
  paperNo?: number | string | null,
): (CatalogPaperSpec & { no: number }) | null {
  const list = AKNU_CATALOG[courseKey]?.sems?.[sem - 1];
  if (!list) return null;
  const n = typeof paperNo === 'number' ? paperNo : parseInt(String(paperNo ?? ''), 10);
  if (Number.isFinite(n) && n >= 1 && n <= list.length) {
    return { ...list[n - 1], no: n };
  }
  const q = normKey(name || '');
  if (q.length < 4) return null;
  let idx = list.findIndex((p) => normKey(p.name) === q);
  if (idx < 0) {
    idx = list.findIndex((p) => {
      const k = normKey(p.name);
      return k.includes(q) || q.includes(k);
    });
  }
  if (idx < 0) {
    const qt = wordTokens(name || '');
    let best = 0;
    let tie = false;
    list.forEach((p, i) => {
      const pt = wordTokens(p.name);
      const score = qt.filter((w) => pt.includes(w)).length;
      if (score > best) {
        best = score;
        idx = i;
        tie = false;
      } else if (score === best && score > 0) {
        tie = true;
      }
    });
    if (best === 0 || tie) idx = -1;
  }
  return idx >= 0 ? { ...list[idx], no: idx + 1 } : null;
}

export function resolvePaperMaxMarks(
  courseKey: CourseKey,
  sem: number,
  subject?: string | null,
  paperNo?: number | null,
): { maxInternal: number; maxExternal: number; maxTotal: number; credits: number } {
  const cat = findCatalogPaper(courseKey, sem, subject, paperNo);
  if (cat) {
    return {
      maxInternal: cat.int,
      maxExternal: cat.ext,
      maxTotal: cat.int + cat.ext,
      credits: cat.credits,
    };
  }
  const low = String(subject || '').toLowerCase();
  if (low.includes('seminar') || low.includes('clinical legal education')) {
    return { maxInternal: 100, maxExternal: 0, maxTotal: 100, credits: 2 };
  }
  if (low.includes('practical training')) {
    if (low.includes('ethics') || low.includes('alternate dispute') || low.includes('adr')) {
      return { maxInternal: 50, maxExternal: 50, maxTotal: 100, credits: 3 };
    }
    return { maxInternal: 100, maxExternal: 0, maxTotal: 100, credits: 3 };
  }
  return { maxInternal: 25, maxExternal: 75, maxTotal: 100, credits: 6 };
}

export function splitMarksByPaperSpec(
  totalMarks: number,
  spec: { maxInternal: number; maxExternal: number },
  isAb = false,
): { internalMarks: number; externalMarks: number; totalMarks: number } {
  if (isAb) {
    return { internalMarks: 0, externalMarks: 0, totalMarks: 0 };
  }
  const total = Math.max(0, Math.min(spec.maxInternal + spec.maxExternal || 100, Math.round(totalMarks)));
  if (spec.maxInternal === 0) {
    return { internalMarks: 0, externalMarks: total, totalMarks: total };
  }
  if (spec.maxExternal === 0) {
    return { internalMarks: total, externalMarks: 0, totalMarks: total };
  }
  const maxSum = spec.maxInternal + spec.maxExternal;
  const intPortion = Math.min(
    spec.maxInternal,
    Math.round((total * spec.maxInternal) / maxSum),
  );
  const extPortion = Math.min(spec.maxExternal, Math.max(0, total - intPortion));
  return {
    internalMarks: intPortion,
    externalMarks: extPortion,
    totalMarks: intPortion + extPortion,
  };
}

function resolveGradeScale(regNo?: string, batch?: string): GradeScale {
  const parsed = parseBatchSpan(batch);
  if (parsed) {
    return parsed.startYear < 2024 ? 'old' : 'new';
  }
  if (regNo) {
    const d = decodeRegNo(regNo);
    const y = Number(d.batchYear);
    if (Number.isFinite(y) && y > 0) {
      return y < 2024 ? 'old' : 'new';
    }
  }
  return 'new';
}

export function gradePointForLetter(
  letter: string,
  scale: GradeScale = 'new',
): number {
  const up = String(letter || '').trim().toUpperCase();
  if (scale === 'old') {
    const found = GRADES_OLD.find((g) => g[0] === up);
    if (found) return found[1];
  }
  const foundNew = GRADES_NEW.find((g) => g[1] === up);
  if (foundNew) return foundNew[2];
  const fallbackOld = GRADES_OLD.find((g) => g[0] === up);
  return fallbackOld ? fallbackOld[1] : 0;
}

export function approximateMarksForGrade(
  letter: string,
  scale: GradeScale = 'new',
): number {
  const up = String(letter || '').trim().toUpperCase();
  if (up === 'AB' || up === 'ABS' || up === 'ABSENT') return 0;
  if (up === 'F' || up === 'FAIL') return 25;
  if (scale === 'old') {
    const found = GRADES_OLD.find((g) => g[0] === up);
    if (found) return found[2];
  }
  const mapNew: Record<string, number> = {
    O: 95,
    'A+': 88,
    A: 85,
    'B+': 78,
    B: 75,
    C: 65,
    D: 55,
    E: 45,
    P: 42,
  };
  return mapNew[up] ?? 50;
}

export function gradeFromMarks(
  totalMarks: number,
  regNo?: string,
  batch?: string,
  isAb = false,
): { grade: string; gradePoint: number; status: ResultStatus; scale: GradeScale } {
  const scale = resolveGradeScale(regNo, batch);
  if (isAb) {
    return { grade: 'AB', gradePoint: 0, status: 'AB', scale };
  }
  const marks = Number(totalMarks) || 0;
  if (marks < 40) {
    return { grade: 'F', gradePoint: 0, status: 'Fail', scale };
  }
  if (scale === 'old') {
    if (marks >= 90) return { grade: 'O', gradePoint: 10, status: 'Pass', scale };
    if (marks >= 80) return { grade: 'A+', gradePoint: 9, status: 'Pass', scale };
    if (marks >= 70) return { grade: 'A', gradePoint: 8, status: 'Pass', scale };
    if (marks >= 60) return { grade: 'B+', gradePoint: 7, status: 'Pass', scale };
    if (marks >= 55) return { grade: 'B', gradePoint: 6, status: 'Pass', scale };
    if (marks >= 45) return { grade: 'C', gradePoint: 5, status: 'Pass', scale };
    return { grade: 'P', gradePoint: 4, status: 'Pass', scale };
  }
  const found = GRADES_NEW.find((g) => marks >= g[0]) || GRADES_NEW[GRADES_NEW.length - 1];
  return { grade: found[1], gradePoint: found[2], status: 'Pass', scale };
}

export function classifyCgpa(cgpa: number, courseKey: CourseKey = 'LLB'): string {
  const val = Number(cgpa) || 0;
  if (val <= 0) return 'Not evaluated';
  const rounded = Math.floor(val * 100 + 1e-9) / 100;
  const thresholds = AKNU_CATALOG[courseKey]?.classes || AKNU_CATALOG.LLB.classes;
  for (const [minCgpa, label] of thresholds) {
    if (rounded >= minCgpa) return label;
  }
  return 'Not evaluated';
}

export function classifyStudentClass(
  courseKey: CourseKey,
  cgpa: number,
  arrearsCount: number,
  semestersEntered: number,
): string {
  if (semestersEntered <= 0) return 'Not evaluated';
  if (arrearsCount > 0) return 'Fail';
  if (cgpa <= 0) return 'Not evaluated';
  return classifyCgpa(cgpa, courseKey);
}

export function summarizeStudentPapers(
  papers: PaperResultRecord[],
  course: string,
  regNo?: string,
  batch?: string,
): {
  semestersEntered: number;
  totalSemesters: number;
  arrearsCount: number;
  cgpa: number;
  percentage: number;
  studentClass: string;
} {
  const cKey = courseKeyOf(course, regNo);
  const totalSemesters = totalSemestersForCourse(course, regNo);
  if (!papers.length) {
    return {
      semestersEntered: 0,
      totalSemesters,
      arrearsCount: 0,
      cgpa: 0,
      percentage: 0,
      studentClass: 'Not evaluated',
    };
  }
  const sems = new Set<number>();
  let arrearsCount = 0;
  let totalCredits = 0;
  let weightedPoints = 0;
  for (const p of papers) {
    if (p.semester > 0) sems.add(p.semester);
    const credits = Math.max(1, Number(p.credits) || 6);
    totalCredits += credits;
    if (p.status === 'Pass') {
      const gp =
        typeof p.gradePoint === 'number' && p.gradePoint > 0
          ? p.gradePoint
          : gradePointForLetter(p.grade, resolveGradeScale(regNo, batch)) ||
            gradeFromMarks(p.totalMarks, regNo, batch, false).gradePoint;
      weightedPoints += credits * gp;
    } else {
      arrearsCount++;
    }
  }
  const semestersEntered = sems.size;
  const rawCgpa = totalCredits > 0 ? weightedPoints / totalCredits : 0;
  const cgpa = Number(Math.min(10, rawCgpa).toFixed(2));
  const percentage = Number((cgpa * 10).toFixed(2));
  const studentClass = classifyStudentClass(
    cKey,
    cgpa,
    arrearsCount,
    semestersEntered,
  );
  return {
    semestersEntered,
    totalSemesters,
    arrearsCount,
    cgpa,
    percentage,
    studentClass,
  };
}

export function releaseGroupLabel(row: AknuIncomingRow): string {
  const g = String(row.group || '').trim();
  const t = String(row.title || '').trim();
  const combined = `${g} ${t}`.toLowerCase();
  if (/\brv\b|reval/.test(combined)) return 'Revaluation';
  if (/backlog|supp/.test(combined) && !/regular/.test(combined)) {
    return 'Supplementary';
  }
  if (/regular\s*&?\s*backlog|regular\s+and\s+backlog/.test(combined)) {
    return 'Regular & Backlog';
  }
  return g || 'Regular';
}

export function classifyAttemptMode(
  row: AknuIncomingRow,
  prevNonRvTries: number,
): AttemptMode {
  const g = `${row.group || ''} ${row.title || ''}`.toLowerCase();
  if (/\brv\b|reval/.test(g)) return 'Revaluation';
  if (prevNonRvTries > 0 || (/(backlog|supp)/.test(g) && !/regular/.test(g))) {
    return 'Supplementary';
  }
  return 'Regular';
}

const RESULT_DATE_MONTH_MAP: Record<string, string> = {
  jan: '01',
  january: '01',
  feb: '02',
  february: '02',
  mar: '03',
  march: '03',
  apr: '04',
  april: '04',
  may: '05',
  jun: '06',
  june: '06',
  jul: '07',
  july: '07',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  oct: '10',
  october: '10',
  nov: '11',
  november: '11',
  dec: '12',
  december: '12',
};

export function normalizeResultDateIso(raw?: string | null): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

  // Handle full ISO timestamps (e.g. "2026-03-18T18:30:00.000Z" -> IST calendar date YYYY-MM-DD)
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
      const parsed = new Date(s);
      if (!Number.isNaN(parsed.getTime())) {
        try {
          const istDate = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Kolkata',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(parsed);
          if (/^\d{4}-\d{2}-\d{2}$/.test(istDate)) return istDate;
        } catch {
          // fallback below
        }
      }
    }
    return s.slice(0, 10);
  }

  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2})$/.exec(s);
  if (dmy) {
    const dd = dmy[1].padStart(2, '0');
    const mm = dmy[2].padStart(2, '0');
    const yyyy = dmy[3];
    if (Number(mm) >= 1 && Number(mm) <= 12 && Number(dd) >= 1 && Number(dd) <= 31) {
      return `${yyyy}-${mm}-${dd}`;
    }
  }

  const dMonY = /^(\d{1,2})\s+([A-Za-z]{3,9})[,\s]+(20\d{2})$/.exec(s);
  if (dMonY) {
    const dd = dMonY[1].padStart(2, '0');
    const monKey = dMonY[2].toLowerCase();
    const mm = RESULT_DATE_MONTH_MAP[monKey] || RESULT_DATE_MONTH_MAP[monKey.slice(0, 3)];
    if (mm && Number(dd) >= 1 && Number(dd) <= 31) {
      return `${dMonY[3]}-${mm}-${dd}`;
    }
  }

  return '';
}

function normalizeIncomingGradeCategory(rawGrade: string): 'pass' | 'ab' | 'fail' {
  const g = String(rawGrade || '').trim().toUpperCase().replace(/\.+$/, '');
  if (g === 'AB' || g === 'ABS' || g === 'ABSENT') return 'ab';
  if (g === 'F' || g === 'FAIL' || g === 'I' || g === 'NC' || !g) return 'fail';
  return 'pass';
}

export function foldAknuRowsToPapers(
  studentId: string,
  regNo: string,
  studentName: string,
  course: string,
  batch: string,
  rows: AknuIncomingRow[],
  existingPapers: PaperResultRecord[] = [],
): { papers: PaperResultRecord[]; added: number; updated: number; kept: number } {
  const cKey = courseKeyOf(course, regNo);
  const prefix = cKey === 'BALLB' ? 'BA' : 'BL';
  const existingById = new Map(existingPapers.map((p) => [p.id, p]));
  const scale = resolveGradeScale(regNo, batch);

  interface GroupedAttempt {
    semester: number;
    subject: string;
    paperNo: number | null;
    paperCode: string;
    credits: number;
    attempts: Array<{
      mode: AttemptMode;
      exam: string;
      grade: string;
      date: string;
      cat: 'pass' | 'ab' | 'fail';
    }>;
  }

  const grouped = new Map<string, GroupedAttempt>();

  for (const r of rows) {
    const sem = Number(r.semester) || 0;
    if (sem <= 0) continue;
    const catPaper = findCatalogPaper(cKey, sem, r.subjectName, r.order);
    const pNo = catPaper?.no ?? r.order ?? null;
    const subject = catPaper?.name || r.subjectName || `Paper ${pNo || ''}`.trim();
    const paperCode = `${prefix}${sem}${String(pNo || 1).padStart(2, '0')}`;
    const key = `${sem}|${paperCode}`;

    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        semester: sem,
        subject,
        paperNo: pNo,
        paperCode,
        credits: Number(r.credits) || catPaper?.credits || 6,
        attempts: [],
      };
      grouped.set(key, entry);
    }
    const prevNonRv = entry.attempts.filter((a) => a.mode !== 'Revaluation').length;
    const mode = classifyAttemptMode(r, prevNonRv);
    const cat = normalizeIncomingGradeCategory(r.grade);
    entry.attempts.push({
      mode,
      exam: r.session || '',
      grade: String(r.grade || '').trim().toUpperCase(),
      date: r.date || '',
      cat,
    });
  }

  const shortMode = (m: AttemptMode) =>
    m === 'Regular' ? 'Reg' : m === 'Supplementary' ? 'Supp' : 'RV';

  const papers: PaperResultRecord[] = [];
  let added = 0;
  let updated = 0;
  let kept = 0;

  for (const entry of grouped.values()) {
    const id = `${regNo}-${entry.paperCode}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    const existing = existingById.get(id);
    const latest = entry.attempts[entry.attempts.length - 1];
    const clearedAttempt = entry.attempts.find((a) => a.cat === 'pass') || null;
    const finalAttempt = clearedAttempt || latest;
    const status: ResultStatus =
      finalAttempt.cat === 'pass'
        ? 'Pass'
        : finalAttempt.cat === 'ab'
          ? 'AB'
          : 'Fail';
    const gp = status === 'Pass' ? gradePointForLetter(finalAttempt.grade, scale) : 0;
    const spec = resolvePaperMaxMarks(cKey, entry.semester, entry.subject, entry.paperNo);
    const approxTotal =
      status === 'AB'
        ? 0
        : approximateMarksForGrade(finalAttempt.grade, scale);
    const split =
      existing && existing.totalMarks > 0 && existing.grade === finalAttempt.grade
        ? {
            internalMarks: existing.internalMarks,
            externalMarks: existing.externalMarks,
            totalMarks: existing.totalMarks,
          }
        : splitMarksByPaperSpec(approxTotal, spec, status === 'AB');

    const historyStr = entry.attempts
      .map((a) => `${a.grade} (${shortMode(a.mode)}${a.exam ? ` ${a.exam}` : ''})`)
      .join(' → ');

    const nonRvAttempts = Math.max(
      1,
      entry.attempts.filter((a) => a.mode !== 'Revaluation').length,
    );

    const attemptIsoDates = entry.attempts
      .map((a) => normalizeResultDateIso(a.date))
      .filter(Boolean);
    const latestAttemptIso =
      normalizeResultDateIso(latest.date) ||
      (attemptIsoDates.length > 0 ? attemptIsoDates[attemptIsoDates.length - 1] : '');
    const clearedAttemptIso = clearedAttempt ? normalizeResultDateIso(clearedAttempt.date) : '';
    const resolvedResultDate = latestAttemptIso || clearedAttemptIso || existing?.resultDate || '';

    const record: PaperResultRecord = {
      id,
      studentId,
      regNo,
      studentName,
      course,
      semester: entry.semester,
      session: latest.exam || '',
      paperCode: entry.paperCode,
      subject: entry.subject,
      internalMarks: split.internalMarks,
      externalMarks: split.externalMarks,
      totalMarks: split.totalMarks,
      credits: entry.credits,
      grade: finalAttempt.grade || (status === 'AB' ? 'AB' : 'F'),
      status,
      clearedThrough: clearedAttempt ? clearedAttempt.mode : 'Not cleared',
      clearedDate: clearedAttempt
        ? clearedAttempt.exam || clearedAttemptIso || 'Cleared'
        : 'Not cleared',
      ...(resolvedResultDate ? { resultDate: resolvedResultDate } : {}),
      attempts: nonRvAttempts,
      history: historyStr,
      gradePoint: gp,
      ownerId: existing?.ownerId,
    };

    if (!existing) added++;
    else if (
      existing.grade !== record.grade ||
      existing.status !== record.status ||
      existing.attempts !== record.attempts ||
      existing.history !== record.history ||
      (record.resultDate && existing.resultDate !== record.resultDate)
    ) {
      updated++;
    } else {
      kept++;
    }
    papers.push(record);
  }

  return { papers, added, updated, kept };
}

export interface MinimalPaperForEvaluation {
  studentId?: string;
  regNo?: string;
  semester: number;
  status: ResultStatus;
  grade: string;
}

export function computeCohortProgressMap(
  students: Array<{
    id: string;
    regNo: string;
    course: string;
    batch: string;
    deleted?: boolean;
    transferStatus?: string;
  }>,
  results: MinimalPaperForEvaluation[],
  extraSemestersByReg?: Map<string, Set<number>>,
): Map<string, CohortProgressInfo> {
  const byStudent = new Map<string, MinimalPaperForEvaluation[]>();
  for (const r of results) {
    if (r.studentId) {
      const arr = byStudent.get(r.studentId) || [];
      arr.push(r);
      byStudent.set(r.studentId, arr);
    }
    if (r.regNo) {
      const rk = `reg:${r.regNo.trim().toUpperCase()}`;
      const arr = byStudent.get(rk) || [];
      arr.push(r);
      byStudent.set(rk, arr);
    }
  }

  const cohortMap = new Map<
    string,
    {
      courseKey: CourseKey;
      batch: string;
      studentCount: number;
      semSet: Set<number>;
      semCounts: Map<number, number>;
    }
  >();

  for (const s of students) {
    if (s.deleted || s.transferStatus === 'Transferred Out') continue;
    const ck = canonicalCohortKey(s.course, s.batch, s.regNo);
    if (!ck) continue;
    const cKey = courseKeyOf(s.course, s.regNo);
    const [, normBatch = s.batch] = ck.split('|');
    let info = cohortMap.get(ck);
    if (!info) {
      info = {
        courseKey: cKey,
        batch: normBatch,
        studentCount: 0,
        semSet: new Set<number>(),
        semCounts: new Map<number, number>(),
      };
      cohortMap.set(ck, info);
    }
    info.studentCount++;
    const pById = s.id ? byStudent.get(s.id) || [] : [];
    const pByReg = s.regNo ? byStudent.get(`reg:${s.regNo.trim().toUpperCase()}`) || [] : [];
    const papers = pById.length >= pByReg.length ? pById : pByReg;
    const stuSems = new Set<number>();
    for (const p of papers) {
      if (p.semester > 0) stuSems.add(p.semester);
    }
    const extraSems = extraSemestersByReg?.get(s.regNo);
    if (extraSems) {
      for (const sem of extraSems) {
        if (sem > 0) stuSems.add(sem);
      }
    }
    for (const sem of stuSems) {
      info.semSet.add(sem);
      info.semCounts.set(sem, (info.semCounts.get(sem) || 0) + 1);
    }
  }

  const out = new Map<string, CohortProgressInfo>();
  for (const [ck, info] of cohortMap.entries()) {
    const published = Array.from(info.semSet).sort((a, b) => a - b);
    const threshold = Math.max(2, Math.ceil(info.studentCount * 0.25));
    let completed = 0;
    for (const sem of published) {
      if ((info.semCounts.get(sem) || 0) >= threshold) {
        completed = Math.max(completed, sem);
      }
    }
    if (completed === 0 && published.length > 0 && info.studentCount <= 2) {
      completed = published[published.length - 1];
    }
    out.set(ck, {
      cohortKey: ck,
      courseKey: info.courseKey,
      batch: info.batch,
      completedSemester: completed,
      publishedSemesters: published,
      studentCount: info.studentCount,
    });
  }
  return out;
}

export interface MinimalPaperForEvaluation {
  studentId?: string;
  regNo?: string;
  semester: number;
  status: ResultStatus;
  grade: string;
  attempts?: number;
  history?: string;
  clearedThrough?: string;
}

function wasPaperAttemptedRegularlyOrPartially(p: MinimalPaperForEvaluation): boolean {
  if (p.status !== 'AB') return true;
  const hist = String(p.history || '').trim();
  if (hist) {
    const segments = hist.split('→').map((s) => s.trim()).filter(Boolean);
    const hasNonAbPriorAttempt = segments.some((seg) => {
      const gradeToken = seg.split(/[\s(]/)[0]?.trim().toUpperCase() || '';
      return Boolean(gradeToken) && !['AB', 'ABS', 'ABSENT'].includes(gradeToken);
    });
    if (hasNonAbPriorAttempt) return true;
  }
  return false;
}

function isPureBacklogAbsentPaper(p: MinimalPaperForEvaluation): boolean {
  if (p.status !== 'AB') return false;
  const hist = String(p.history || '').trim();
  if (hist && /\((?:Supp|Backlog)\b/i.test(hist) && !/\(Reg\b/i.test(hist)) {
    return true;
  }
  return false;
}

export interface DiscontinuationSemesterStatus {
  semester: number;
  attendedCount: number;
  totalPapers: number;
  allAbsent: boolean;
}

export function evaluateStudentDiscontinuation(
  papers: MinimalPaperForEvaluation[],
  options: {
    isRegularBatchCheck?: boolean;
    expectedSemester?: number;
    fetchNotFound?: boolean;
    cohortCompletedSemester?: number;
    cohortPublishedSemesters?: number[];
    batchLabel?: string;
    totalSemesters?: number;
    readmittedSemester?: number;
    allowZeroPaperCohortCheck?: boolean;
  } = {},
): {
  discontinued: boolean;
  reason: string;
  semester: number;
  rule9EligibleSemesters: number[];
  semesters: DiscontinuationSemesterStatus[];
} {
  const bySem = new Map<number, MinimalPaperForEvaluation[]>();
  for (const p of papers) {
    if (p.semester <= 0) continue;
    const list = bySem.get(p.semester) || [];
    list.push(p);
    bySem.set(p.semester, list);
  }

  const semesters: DiscontinuationSemesterStatus[] = Array.from(bySem.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([semester, list]) => {
      const attendedCount = list.filter((p) => wasPaperAttemptedRegularlyOrPartially(p)).length;
      const pureBacklogAbsentOnly =
        list.length > 0 &&
        attendedCount === 0 &&
        list.every((p) => isPureBacklogAbsentPaper(p));
      return {
        semester,
        attendedCount,
        totalPapers: list.length,
        allAbsent: list.length > 0 && attendedCount === 0 && !pureBacklogAbsentOnly,
      };
    });

  const rule9EligibleSemesters = semesters
    .filter((s) => !s.allAbsent && s.attendedCount > 0)
    .map((s) => s.semester);

  if (options.isRegularBatchCheck && options.fetchNotFound && options.allowZeroPaperCohortCheck) {
    const sem = options.expectedSemester || options.cohortCompletedSemester || 1;
    return {
      discontinued: true,
      reason: `Discontinued — No regular result record found on AKNU portal for Sem ${sem} (AKNU Rule 3 / Rule 9)`,
      semester: sem,
      rule9EligibleSemesters,
      semesters,
    };
  }

  // Only treat an all-AB semester as discontinuing if the student did NOT attend any later semester.
  // Otherwise (e.g., partial/backlog-only rows in Sem II or III followed by active Sem IV–VI exams),
  // the student continued under AKNU Rule 9 and must not be retroactively marked Discontinued.
  const highestAttendedSem = rule9EligibleSemesters.reduce(
    (maxSem, sem) => Math.max(maxSem, sem),
    0,
  );
  const allAbsentSem = semesters.find(
    (s) =>
      s.allAbsent &&
      s.semester > highestAttendedSem &&
      (!options.readmittedSemester || s.semester >= options.readmittedSemester),
  );
  if (allAbsentSem) {
    return {
      discontinued: true,
      reason: `Discontinued — Marked AB in all papers for Sem ${allAbsentSem.semester} (AKNU Rule 9)`,
      semester: allAbsentSem.semester,
      rule9EligibleSemesters,
      semesters,
    };
  }

  const cohortDone = options.cohortCompletedSemester || 0;
  const highestStudentSem = semesters.reduce((m, s) => Math.max(m, s.semester), 0);
  if (cohortDone > 0 && options.allowZeroPaperCohortCheck) {
    if (papers.length === 0) {
      return {
        discontinued: true,
        reason: `Discontinued — Cohort reached Sem ${cohortDone}, student has no published AKNU papers`,
        semester: cohortDone,
        rule9EligibleSemesters,
        semesters,
      };
    }
    if (
      highestStudentSem > 0 &&
      cohortDone - highestStudentSem >= 1 &&
      (!options.readmittedSemester || highestStudentSem < options.readmittedSemester)
    ) {
      const missedSem = highestStudentSem + 1;
      if ((options.cohortPublishedSemesters || []).includes(missedSem)) {
        return {
          discontinued: true,
          reason: `Discontinued — Missed cohort Sem ${missedSem} exams (AKNU Rule 3 / Rule 9)`,
          semester: missedSem,
          rule9EligibleSemesters,
          semesters,
        };
      }
    }
  }

  return {
    discontinued: false,
    reason: '',
    semester: 0,
    rule9EligibleSemesters,
    semesters,
  };
}

const DISTRICT_VARIANTS: string[][] = [
  ['Srikakulam'],
  ['Parvathipuram Manyam', 'Parvathipuram', 'Manyam'],
  ['Vizianagaram', 'Vijayanagaram'],
  ['Visakhapatnam', 'Vishakhapatnam', 'Visakapatnam', 'Vishakapatnam', 'Vizag'],
  ['Alluri Sitharama Raju', 'Alluri Sitarama Raju', 'Alluri Seetharama Raju', 'ASR'],
  ['Anakapalli', 'Anakapalle'],
  ['Kakinada'],
  ['East Godavari', 'E Godavari'],
  ['Dr. B.R. Ambedkar Konaseema', 'Ambedkar Konaseema', 'Dr Ambedkar Konaseema', 'BR Ambedkar Konaseema', 'Konaseema'],
  ['West Godavari', 'W Godavari'],
  ['Eluru'],
  ['NTR'],
  ['Krishna'],
  ['Palnadu', 'Palanadu'],
  ['Guntur'],
  ['Bapatla'],
  ['Prakasam'],
  ['Sri Potti Sriramulu Nellore', 'SPSR Nellore', 'Nellore'],
  ['Kurnool'],
  ['Nandyal'],
  ['Anantapur', 'Anantapuramu', 'Ananthapur', 'Ananthapuramu', 'Anantapuram'],
  ['Sri Sathya Sai', 'Sri Satya Sai', 'Sathya Sai'],
  ['YSR Kadapa', 'Y.S.R. Kadapa', 'Kadapa', 'Cuddapah', 'YSR'],
  ['Annamayya', 'Annamaiah'],
  ['Chittoor'],
  ['Tirupati'],
];

const STATE_VARIANTS: string[][] = [
  ['Andhra Pradesh', 'AP', 'Andhra'],
  ['Telangana', 'TS', 'TG', 'Telengana'],
  ['Tamil Nadu', 'TN', 'Tamilnadu'],
  ['Karnataka', 'Karnatak'],
  ['Kerala'],
  ['Odisha', 'Orissa'],
  ['Maharashtra'],
  ['Madhya Pradesh', 'MP'],
  ['Uttar Pradesh', 'UP'],
  ['West Bengal'],
  ['Delhi', 'New Delhi'],
];

const CATEGORY_VARIANTS: string[][] = [
  ['Convener', 'Convenor', 'Category A', 'Cat A', 'Cat-A', 'A Category', 'Conveners', 'Convener Quota', 'Convenor Quota'],
  ['Management', 'MGT', 'Mgmt', 'Cat-B', 'Category B', 'Cat B', 'B Category', 'Management Quota'],
  ['Spot', 'Spot Admission', 'Spot Quota'],
];

function buildCanonicalMap(groups: string[][]): Map<string, string> {
  const m = new Map<string, string>();
  for (const group of groups) {
    const canon = group[0];
    for (const alias of group) {
      m.set(normKey(alias), canon);
    }
  }
  return m;
}

const DISTRICT_MAP = buildCanonicalMap(DISTRICT_VARIANTS);
const STATE_MAP = buildCanonicalMap(STATE_VARIANTS);
const CATEGORY_MAP = buildCanonicalMap(CATEGORY_VARIANTS);

export function bloodCanon(raw: unknown): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const compact = trimmed.toLowerCase().replace(/\s+/g, '');
  const m = /^(ab|a|b|o)(\+|-|positive|negative|pos|neg|\+ve|-ve|ve)?$/.exec(compact);
  if (!m) return trimmed.toUpperCase();
  const signRaw = m[2] || '';
  const sign = /^(\+|pos)/.test(signRaw) ? '+' : /^(-|neg)/.test(signRaw) ? '-' : '';
  return `${m[1].toUpperCase()}${sign}`;
}

export function cleanPhone(raw: unknown): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  let digits = trimmed.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return digits.length >= 10 && digits.length <= 12 ? digits : trimmed;
}

export function cleanDistrict(raw: unknown): string {
  const trimmed = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!trimmed) return '';
  const stripped = trimmed
    .toLowerCase()
    .replace(/\b(district|distt?|dt|zilla|ap)\b/g, '')
    .replace(/[^a-z0-9]/g, '');
  return DISTRICT_MAP.get(stripped) || DISTRICT_MAP.get(normKey(trimmed)) || trimmed;
}

export function cleanState(raw: unknown): string {
  const trimmed = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!trimmed) return '';
  return STATE_MAP.get(normKey(trimmed)) || trimmed;
}

export function cleanAdmissionCategory(raw: unknown): string {
  const trimmed = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!trimmed) return '';
  return CATEGORY_MAP.get(normKey(trimmed)) || trimmed;
}
