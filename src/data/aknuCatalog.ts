import type { PaperResultRecord } from '../types/academic';

export type CourseKey = 'LLB' | 'BALLB';
export type AttemptMode = 'Regular' | 'Supplementary' | 'Revaluation';

export interface AknuCatalogPaper {
  no: number;
  name: string;
  int: number;
  ext: number;
  credits: number;
  optional?: boolean;
}

export interface AknuCourseCatalog {
  label: string;
  programme: string;
  sems: AknuCatalogPaper[][];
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
  completedSemester: number;
  publishedSemesters: number[];
  totalStudents?: number;
}

export interface MinimalPaperForEvaluation {
  semester: number;
  status: 'Pass' | 'Fail' | 'AB';
  grade?: string;
  history?: string;
  paperCode?: string;
  subject?: string;
}

const UPPER_SEMS_COMMON = (
  _prefix: string,
): [AknuCatalogPaper[], AknuCatalogPaper[], AknuCatalogPaper[], AknuCatalogPaper[]] => [
  // Sem 3 / 7
  [
    { no: 1, name: 'Property Laws including Transfer of Property Act and Easements Act', int: 25, ext: 75, credits: 6 },
    { no: 2, name: 'Labour and Industrial Law-I', int: 25, ext: 75, credits: 6 },
    { no: 3, name: 'Company Law', int: 25, ext: 75, credits: 6 },
    { no: 4, name: 'Administrative Law', int: 25, ext: 75, credits: 6 },
    { no: 5, name: 'Interpretation of Statutes and Principles of Legislation', int: 25, ext: 75, credits: 6 },
    { no: 6, name: 'Seminar & Clinical Legal Education', int: 0, ext: 100, credits: 2 },
  ],
  // Sem 4 / 8
  [
    { no: 1, name: 'Labour and Industrial Law-II', int: 25, ext: 75, credits: 6 },
    { no: 2, name: 'Public International Law', int: 25, ext: 75, credits: 6 },
    { no: 3, name: 'Principles of Taxation Law', int: 25, ext: 75, credits: 6 },
    { no: 4, name: 'Intellectual Property Rights Litigation', int: 25, ext: 75, credits: 6 },
    { no: 5, name: 'Land Laws', int: 25, ext: 75, credits: 6 },
    { no: 6, name: 'Seminar & Clinical Legal Education', int: 0, ext: 100, credits: 2 },
  ],
  // Sem 5 / 9
  [
    { no: 1, name: 'Civil Procedure Code and Limitation Act', int: 25, ext: 75, credits: 6 },
    {
      no: 2,
      name: 'Law of Crimes-II (Bharatiya Nagarika Suraksha Sanhita, Juvenile Justice Act and Probation of Offenders Act)',
      int: 25,
      ext: 75,
      credits: 6,
    },
    { no: 3, name: 'Law of Evidence (Bharatiya Sakshya Adhiniyam)', int: 25, ext: 75, credits: 6 },
    { no: 4, name: 'Insurance Law', int: 25, ext: 75, credits: 6 },
    { no: 5, name: 'Media Law including Right to Information', int: 25, ext: 75, credits: 6, optional: true },
    { no: 6, name: 'International Human Rights', int: 25, ext: 75, credits: 6, optional: true },
    { no: 7, name: 'Seminar & Clinical Legal Education', int: 0, ext: 100, credits: 2 },
  ],
  // Sem 6 / 10
  [
    { no: 1, name: 'Practical Training-I (Drafting, Pleading, Conveyancing)', int: 100, ext: 0, credits: 3 },
    {
      no: 2,
      name: 'Practical Training-II (Professional Ethics and Professional Accounting System)',
      int: 50,
      ext: 50,
      credits: 3,
    },
    { no: 3, name: 'Practical Training-III (Alternate Dispute Resolution)', int: 50, ext: 50, credits: 3 },
    { no: 4, name: 'Practical Training-IV (Moot Court Exercise and Internship)', int: 100, ext: 0, credits: 3 },
    { no: 5, name: 'Penology and Victimology', int: 25, ext: 75, credits: 6, optional: true },
    { no: 6, name: 'Women and Criminal Law', int: 25, ext: 75, credits: 6, optional: true },
    { no: 7, name: 'Seminar & Clinical Legal Education', int: 0, ext: 100, credits: 2 },
  ],
];

export const AKNU_CATALOG: Record<CourseKey, AknuCourseCatalog> = {
  LLB: {
    label: 'LL.B. (3-Year)',
    programme: 'LL.B. (3-Year)',
    sems: [
      // Sem 1
      [
        { no: 1, name: 'Law of Contracts-I (General Principles of Contract (Secs 1 to 75) including Specific Relief Act)', int: 25, ext: 75, credits: 6 },
        { no: 2, name: 'Constitutional Law-I', int: 25, ext: 75, credits: 6 },
        { no: 3, name: 'Law of Torts including M.V. Act and Consumer Law', int: 25, ext: 75, credits: 6 },
        { no: 4, name: 'Law of Crimes-I (Bharatiya Nyaya Sanhita)', int: 25, ext: 75, credits: 6 },
        { no: 5, name: 'Family Law-I (Family Relations)', int: 25, ext: 75, credits: 6 },
        { no: 6, name: 'Seminar & Clinical Legal Education', int: 0, ext: 100, credits: 2 },
      ],
      // Sem 2
      [
        { no: 1, name: 'Law of Contracts-II (Special Contracts)', int: 25, ext: 75, credits: 6 },
        { no: 2, name: 'Constitutional Law-II', int: 25, ext: 75, credits: 6 },
        { no: 3, name: 'Environmental Law', int: 25, ext: 75, credits: 6 },
        { no: 4, name: 'Jurisprudence', int: 25, ext: 75, credits: 6 },
        { no: 5, name: 'Family Law-II (Succession Law)', int: 25, ext: 75, credits: 6 },
        { no: 6, name: 'Seminar & Clinical Legal Education', int: 0, ext: 100, credits: 2 },
      ],
      ...UPPER_SEMS_COMMON('BL'),
    ],
  },
  BALLB: {
    label: 'B.A. LL.B. (5-Year)',
    programme: 'B.A. LL.B. (5-Year)',
    sems: [
      // Sem 1
      [
        { no: 1, name: 'General English-I', int: 25, ext: 75, credits: 6 },
        { no: 2, name: 'Political Science-I (Principles of Political Science Theory and Organization)', int: 25, ext: 75, credits: 6 },
        { no: 3, name: 'Economics-I (General Principles of Economics)', int: 25, ext: 75, credits: 6 },
        { no: 4, name: 'Law of Contracts-I (General Principles of Contract (Secs 1 to 75) including Specific Relief Act)', int: 25, ext: 75, credits: 6 },
        { no: 5, name: 'Seminar & Clinical Legal Education', int: 0, ext: 100, credits: 2 },
      ],
      // Sem 2
      [
        { no: 1, name: 'General English-II', int: 25, ext: 75, credits: 6 },
        { no: 2, name: 'Political Science-II (Foundations of Political Obligations)', int: 25, ext: 75, credits: 6 },
        { no: 3, name: 'Sociology-I (General Principles of Sociology)', int: 25, ext: 75, credits: 6 },
        { no: 4, name: 'Law of Contracts-II (Special Contracts)', int: 25, ext: 75, credits: 6 },
        { no: 5, name: 'Seminar & Clinical Legal Education', int: 0, ext: 100, credits: 2 },
      ],
      // Sem 3
      [
        { no: 1, name: 'Political Science-III (Indian Political Thought)', int: 25, ext: 75, credits: 6 },
        { no: 2, name: 'Economics-II (Indian Economic Policy)', int: 25, ext: 75, credits: 6 },
        { no: 3, name: 'Law of Torts including M.V. Act and Consumer Law', int: 25, ext: 75, credits: 6 },
        { no: 4, name: 'Constitutional Law-I', int: 25, ext: 75, credits: 6 },
        { no: 5, name: 'Seminar & Clinical Legal Education', int: 0, ext: 100, credits: 2 },
      ],
      // Sem 4
      [
        { no: 1, name: 'Political Science-IV (Principles of Public Administration)', int: 25, ext: 75, credits: 6 },
        { no: 2, name: 'Sociology-II (Sociology Theories)', int: 25, ext: 75, credits: 6 },
        { no: 3, name: 'Constitutional Law-II', int: 25, ext: 75, credits: 6 },
        { no: 4, name: 'Law of Crimes-I (Bharatiya Nyaya Sanhita)', int: 25, ext: 75, credits: 6 },
        { no: 5, name: 'Seminar & Clinical Legal Education', int: 0, ext: 100, credits: 2 },
      ],
      // Sem 5
      [
        { no: 1, name: 'Political Science-V (International Relations and Organization)', int: 25, ext: 75, credits: 6 },
        { no: 2, name: 'Economics-III (Money, Banking and Fiscal Policy)', int: 25, ext: 75, credits: 6 },
        { no: 3, name: 'Family Law-I (Family Relations)', int: 25, ext: 75, credits: 6 },
        { no: 4, name: 'Environmental Law', int: 25, ext: 75, credits: 6 },
        { no: 5, name: 'History of Courts, Legislatures and Legal Profession in India', int: 25, ext: 75, credits: 6 },
        { no: 6, name: 'Seminar & Clinical Legal Education', int: 0, ext: 100, credits: 2 },
      ],
      // Sem 6
      [
        { no: 1, name: 'Political Science-VI (Local Self Government)', int: 25, ext: 75, credits: 6 },
        { no: 2, name: 'Sociology-III (Rural, Urban and Tribal Sociology of India)', int: 25, ext: 75, credits: 6 },
        { no: 3, name: 'Family Law-II (Succession)', int: 25, ext: 75, credits: 6 },
        { no: 4, name: 'Jurisprudence', int: 25, ext: 75, credits: 6 },
        { no: 5, name: 'Local Legal Language (Introduction of Law in Telugu)', int: 25, ext: 75, credits: 6 },
        { no: 6, name: 'Seminar & Clinical Legal Education', int: 0, ext: 100, credits: 2 },
      ],
      ...UPPER_SEMS_COMMON('BA'),
    ],
  },
};

export const AKNU_RULES: string[] = [
  'Theory papers carry 75 External + 25 Internal marks (100 total). Passing requires a minimum of 40% overall (and minimum 30/75 in External university examination where applicable).',
  'Seminar & Clinical Legal Education papers are evaluated purely externally for 100 marks (2 credits).',
  'Practical Training I & IV (final semester) are evaluated internally for 100 marks (3 credits); Practical Training II & III carry 50 Internal + 50 External marks (3 credits).',
  '2024–25+ Grading Scale: O (10 pts, >=90), A (9 pts, 80–89), B (8 pts, 70–79), C (7 pts, 60–69), D (6 pts, 50–59), E (5 pts, 40–49), F (0 pts, <40), AB (0 pts, Absent).',
  'Pre-2024 Grading Scale: O (10), A+ (9), A (8), B+ (7), B (6), C (5), P (4), F (0), AB (0).',
  'CGPA Classification (all papers cleared): Distinction (>= 7.00), First Class (6.00–6.99), Second Class (5.00–5.99), Pass Class (4.00–4.99).',
];

export const AKNU_READMISSION_NOTES: string[] = [
  'Rule 9 (Promotion): A student is eligible for promotion to the next semester provided they appeared in at least one paper of the semester examination (even if failed in all/some papers).',
  'Discontinuation: A student who does not appear for ANY paper (marked AB in all papers of the latest semester or completely absent from published regular examinations) is flagged as Discontinued.',
  'Break of Study & Readmission: A discontinued student or one availing break-of-study may rejoin a subsequent batch only with an official AKNU CDC Readmission / Break-of-Study order.',
  'Transfers: Inter-college transfers into or out of RGIL require formal AKNU CDC approval and update the student batch/status accordingly.',
];

export const DISCONTINUATION_REASONS: string[] = [
  'Absent for all papers in semester examination (Rule 9)',
  'Long absence / shortage of attendance',
  'Personal / financial / medical break of study',
  'Transferred out to another college',
  'Course abandoned / admission cancelled',
];

export const STUDENT_FORM_HEADERS: Record<string, string> = {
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

export const STUDENT_FORM_ORDER: string[] = [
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
];

export function normKey(raw: unknown): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

export const STUDENT_HEADER_RULES: Array<[string, RegExp]> = [
  ['regNo', /^(registernumber|registerno|regno|regdno|registrationnumber|hallticketno)$/],
  ['admissionNo', /^(admissionnumber|admissionno|admno)$/],
  ['course', /^(course|programme|program)$/],
  ['batch', /^(batch|academicbatch|cohort)$/],
  ['lawcetHallTicket', /^(aplawcethallticketnumber|aplawcethallticket|lawcethallticket|lawcetht|cetrankcardno)$/],
  ['lawcetRank', /^(aplawcetrank|lawcetrank|cetrank|rank)$/],
  ['aadhaarName', /^(nameasperaadhaarcard|nameasperaadhaar|aadhaarname|aadharname)$/],
  ['fullName', /^(fullnameaspersscincapitalletters|fullnameasperssc|studentname|fullname|name|candidatename)$/],
  ['gender', /^(gender|sex)$/],
  ['dob', /^(dateofbirthddmmyyyy|dateofbirth|dob|birthdate)$/],
  ['aadhaarMasked', /^(aadhaarnumber|aadhaarno|aadhaar|aadharnumber|aadharno|aadhar|uidai)$/],
  ['identificationMarks', /^(identificationmarksmolesasperssc|identificationmarks|moles)$/],
  ['apaarId', /^(apaarid|apaarno|apaar|abcid)$/],
  ['bloodGroup', /^(bloodgroup|blood)$/],
  ['subCaste', /^(subcaste)$/],
  ['caste', /^(caste|socialstatus|community)$/],
  ['scholarship', /^(eligibleforscholarshipyesno|eligibleforscholarship|scholarship|jvd)$/],
  ['admissionCategory', /^(admissionquota|admissioncategory|quota|category)$/],
  ['specialCategory', /^(specialcategory|specialquota)$/],
  ['fatherName', /^(fathersnameasperapplicantssc10thboard|fathersnameasperssc10thboard|fathersnameasperapplicantsssc10thboard|fathersname|fathername)$/],
  ['motherName', /^(mothersnameasperapplicantssc10thboard|mothersnameasperssc10thboard|mothersnameasperapplicantsssc10thboard|mothersname|mothername)$/],
  ['parentMobile', /^(parentmobilenumber|parentmobile|parentsnumber|fathermobile)$/],
  ['occupation', /^(parentoccupation|occupation|fatheroccupation)$/],
  ['degreeCourseName', /^(nameofthedegreecourse|degreecoursename|degreecourse)$/],
  ['degreeBranch', /^(degreebranchspecialization|degreebranch|specialization)$/],
  ['degreeHallTicket', /^(degreehallticketnumber|degreehallticket)$/],
  ['degreeCgpaPercentage', /^(degreecgpapercentage|degreecgpa|degreepercentage|degreemarks)$/],
  ['degreePassedYearMonth', /^(degreepassedoutyearmonth|degreepassedyear)$/],
  ['degreeCollegeName', /^(degreecollegename|degreecollege)$/],
  ['degreeUniversity', /^(nameoftheuniversity|degreeuniversity|university)$/],
  ['interOtherBoardName', /^(intermediatediplomaotherboardname|interotherboardname)$/],
  ['interBoardName', /^(intermediatediplomaboardname|interboardname|interboard)$/],
  ['interHallTicket', /^(intermediatediplomahallticketnumber|interhallticket)$/],
  ['interMarks', /^(intermediatediplomacgpamarks|intermarks|intermediatemarks)$/],
  ['interPassedYearMonth', /^(intermediatediplomapassedoutyearmonth|interpassedyearmonth|interyear)$/],
  ['interInstitution', /^(intermediatediplomacollegename|interinstitution|intercollege)$/],
  ['sscOtherBoardName', /^(10thsscotherboardname|sscotherboardname)$/],
  ['sscBoardName', /^(10thsscboardname|sscboardname|sscboard)$/],
  ['sscHallTicket', /^(10thsschallticketnumber|sschallticket)$/],
  ['sscGpa', /^(10thssccgpamarks|sscgpa|sscmarks)$/],
  ['sscPassedYearMonth', /^(10thsscpassedoutyearmonth|sscpassedyearmonth|sscyear)$/],
  ['sscSchool', /^(10thsscschoolname|sscschool|schoolname)$/],
  ['alternateMobile', /^(alternatemobilenumberwhatsappnumber|alternatemobile|whatsappnumber|whatsapp)$/],
  ['mobile', /^(mobilenumber|mobile|phoneno|phone|studentmobile)$/],
  ['email', /^(emailid|email|mailid)$/],
  ['doorNo', /^(doorno|houseno|hno)$/],
  ['street', /^(street|streetname|road)$/],
  ['areaLocation', /^(arealocation|area|locality|colony)$/],
  ['villageTown', /^(villagetown|village|town|city)$/],
  ['mandal', /^(mandal|taluk)$/],
  ['district', /^(district|dist)$/],
  ['state', /^(state)$/],
  ['pinCode', /^(pincode|pin|zipcode|postalcode)$/],
];

export function courseKeyOf(course?: unknown, regNo?: unknown): CourseKey {
  const c = String(course ?? '').trim().toLowerCase();
  if (c) {
    if (c.includes('5') || c.includes('b.a') || c.includes('ba ll') || c.includes('ballb') || c.includes('bba')) {
      return 'BALLB';
    }
    if (c.includes('3') || c.includes('ll.b') || c.includes('llb')) {
      return 'LLB';
    }
  }
  const r = String(regNo ?? '').replace(/\s+/g, '');
  if (/^\d{7,14}$/.test(r)) {
    const code2 = r.slice(5, 7);
    if (code2 === '96' || code2 === '82') return 'BALLB';
    if (code2 === '97' || code2 === '84') return 'LLB';
  }
  return 'LLB';
}

export function normProgramme(course?: unknown, regNo?: unknown): 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)' {
  return courseKeyOf(course, regNo) === 'BALLB' ? 'B.A. LL.B. (5-Year)' : 'LL.B. (3-Year)';
}

export function notificationProgrammeKeyOf(course?: unknown, regNo?: unknown): 'LLB' | 'BALLB' | 'BBALLB' {
  const c = String(course ?? '').trim().toLowerCase();
  if (c.includes('bba')) return 'BBALLB';
  return courseKeyOf(course, regNo);
}

export function totalSemestersForCourse(course?: unknown, regNo?: unknown): number {
  return courseKeyOf(course, regNo) === 'BALLB' ? 10 : 6;
}

export function parseBatchSpan(batch?: unknown): { startYear: number; endYear: number; span: number } | null {
  const s = String(batch ?? '').trim();
  const m = /^(20\d{2})\s*[-–—/]\s*(\d{2,4})$/.exec(s);
  if (!m) return null;
  const startYear = Number(m[1]);
  const rawEnd = m[2];
  const endYear = rawEnd.length === 2 ? Math.floor(startYear / 100) * 100 + Number(rawEnd) : Number(rawEnd);
  const span = endYear - startYear;
  if (!Number.isFinite(startYear) || !Number.isFinite(endYear) || span < 1 || span > 8) return null;
  return { startYear, endYear, span };
}

export function formatBatchForStartYear(startYear: number, course?: unknown): string {
  const dur = courseKeyOf(course) === 'BALLB' ? 5 : 3;
  const endYear = startYear + dur;
  return `${startYear}–${String(endYear % 100).padStart(2, '0')}`;
}

export function defaultBatchForCourse(course?: unknown): string {
  const now = new Date();
  const year = now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1;
  return formatBatchForStartYear(year, course);
}

export function isBatchValidForCourse(arg1: unknown, arg2: unknown): boolean {
  const s1 = String(arg1 ?? '').trim();
  const s2 = String(arg2 ?? '').trim();
  let batchStr = s1;
  let courseStr = s2;
  const p1 = parseBatchSpan(s1);
  const p2 = parseBatchSpan(s2);
  if (!p1 && p2) {
    batchStr = s2;
    courseStr = s1;
  }
  const parsed = parseBatchSpan(batchStr);
  if (!parsed) return false;
  const expectedSpan = courseKeyOf(courseStr) === 'BALLB' ? 5 : 3;
  return parsed.span === expectedSpan;
}

export function generateBatchOptionsForCourse(course: unknown, existing: string[] = []): string[] {
  const cKey = courseKeyOf(course);
  const curYear = new Date().getFullYear();
  const set = new Set<string>();
  for (let y = curYear; y >= 2018; y--) {
    set.add(formatBatchForStartYear(y, cKey));
  }
  for (const b of existing) {
    const clean = String(b || '').trim();
    if (!clean) continue;
    const p = parseBatchSpan(clean);
    if (p) {
      if (isBatchValidForCourse(clean, cKey)) {
        set.add(formatBatchForStartYear(p.startYear, cKey));
      } else {
        set.add(clean);
      }
    }
  }
  return Array.from(set).sort((a, b) => b.localeCompare(a));
}

export function generateBatchOptions(existing: string[] = []): string[] {
  const curYear = new Date().getFullYear();
  const set = new Set<string>();
  for (let y = curYear; y >= 2018; y--) {
    set.add(formatBatchForStartYear(y, 'LLB'));
    set.add(formatBatchForStartYear(y, 'BALLB'));
  }
  for (const b of existing) {
    const clean = String(b || '').trim();
    if (clean) set.add(clean);
  }
  return Array.from(set).sort((a, b) => b.localeCompare(a));
}

export function batchIntakeLabel(batch: string): string {
  const parsed = parseBatchSpan(batch);
  if (parsed) return String(parsed.startYear);
  const m = /^(20\d{2})/.exec(String(batch || '').trim());
  return m ? m[1] : String(batch || '').trim();
}

export const RGIL_COLLEGE_CODE = '902';
export const RGIL_COLLEGE_NAME = 'Rajiv Gandhi Institute of Law';
export const AKNU_COURSE_CODES: Record<CourseKey, string> = {
  LLB: '97',
  BALLB: '96',
};

export interface DecodedRegNo {
  valid: boolean;
  batchYear: string;
  collegeCode: string;
  collegeName: string;
  courseCode: string;
  course: CourseKey | null;
  courseDisplay: string;
  batchLabel: string;
  serial: string;
  summary: string;
}

export function decodeRegNo(regNo?: unknown): DecodedRegNo {
  const digits = String(regNo ?? '').replace(/\D/g, '');
  if (!/^\d{8,14}$/.test(digits)) {
    return {
      valid: false,
      batchYear: '',
      collegeCode: '',
      collegeName: '',
      courseCode: '',
      course: null,
      courseDisplay: '',
      batchLabel: '',
      serial: '',
      summary: '',
    };
  }
  const yy = Number(digits.slice(0, 2));
  const batchYearNum = 2000 + yy;
  const collegeCode = digits.slice(2, 5);
  const collegeName = collegeCode === RGIL_COLLEGE_CODE ? RGIL_COLLEGE_NAME : '';
  const courseCode = digits.slice(5, 7);
  const course: CourseKey | null =
    courseCode === '96' || courseCode === '82'
      ? 'BALLB'
      : courseCode === '97' || courseCode === '84'
        ? 'LLB'
        : null;
  const valid =
    batchYearNum >= 2010 &&
    batchYearNum <= 2039 &&
    (course !== null || collegeCode === RGIL_COLLEGE_CODE);
  const courseDisplay =
    course === 'BALLB' ? 'B.A. LL.B. (5-Year)' : course === 'LLB' ? 'LL.B. (3-Year)' : '';
  const batchLabel = course ? formatBatchForStartYear(batchYearNum, course) : '';
  const serial = digits.slice(7);
  const collegeTag = collegeCode === RGIL_COLLEGE_CODE ? ' · RGIL (902)' : '';
  const summary =
    valid && courseDisplay ? `${courseDisplay} · ${batchLabel}${collegeTag} · Roll #${serial}` : '';
  return {
    valid,
    batchYear: String(batchYearNum),
    collegeCode,
    collegeName,
    courseCode,
    course,
    courseDisplay,
    batchLabel,
    serial,
    summary,
  };
}

export function buildAknuRegisterNo(params: {
  admissionYear: number | string;
  course: CourseKey | string;
  rollNumber: number;
  collegeCode?: string;
}): string {
  const yrNum = Number(String(params.admissionYear).trim());
  const yy = Number.isFinite(yrNum)
    ? String(yrNum >= 100 ? yrNum % 100 : yrNum).padStart(2, '0')
    : '00';
  const cKey =
    params.course === 'BALLB' || params.course === 'LLB'
      ? params.course
      : courseKeyOf(params.course);
  const collegeCode = (params.collegeCode || RGIL_COLLEGE_CODE).replace(/\D/g, '').slice(0, 3).padStart(3, '0');
  const courseCode = AKNU_COURSE_CODES[cKey];
  const serial = String(Math.max(1, Math.floor(params.rollNumber))).padStart(5, '0');
  return `${yy}${collegeCode}${courseCode}${serial}`;
}

export function compareAlphabeticalStudentName(a: unknown, b: unknown): number {
  const normA = String(a ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase();
  const normB = String(b ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase();
  return normA.localeCompare(normB, 'en', { sensitivity: 'base' });
}

export function canonicalCohortKey(course?: unknown, batch?: unknown, regNo?: unknown): string {
  const cKey = courseKeyOf(course, regNo);
  const parsed = parseBatchSpan(batch);
  const normBatch = parsed
    ? formatBatchForStartYear(parsed.startYear, cKey)
    : decodeRegNo(regNo).batchLabel || String(batch ?? '').trim();
  if (!normBatch) return '';
  return `${cKey}|${normBatch}`;
}

export function currentAcademicSession(): string {
  const now = new Date();
  const y = now.getFullYear();
  const mo = now.getMonth() + 1;
  const start = mo >= 6 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

const MONTH_MAP: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

export function normalizeResultDateIso(raw?: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

  // ISO datetime (convert to IST +05:30 to preserve university release day)
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const ms = Date.parse(s);
    if (Number.isFinite(ms)) {
      const ist = new Date(ms + 330 * 60 * 1000);
      return ist.toISOString().slice(0, 10);
    }
  }

  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (dmy) {
    const d = Number(dmy[1]);
    const m = Number(dmy[2]);
    const y = Number(dmy[3]);
    if (y >= 2000 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  const dMonY = /^(\d{1,2})[\s,-]+([A-Za-z]{3,9})[\s,-]+(20\d{2})$/.exec(s);
  if (dMonY) {
    const d = Number(dMonY[1]);
    const m = MONTH_MAP[dMonY[2].toLowerCase()];
    const y = Number(dMonY[3]);
    if (m && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  return '';
}

export function gradePointForLetter(grade: string, scale: 'old' | 'new' = 'new'): number {
  const g = String(grade || '').trim().toUpperCase().replace(/\.+$/, '');
  if (scale === 'old') {
    switch (g) {
      case 'O': return 10;
      case 'A+': return 9;
      case 'A': return 8;
      case 'B+': return 7;
      case 'B': return 6;
      case 'C': return 5;
      case 'P':
      case 'D':
      case 'E': return 4;
      default: return 0;
    }
  }
  switch (g) {
    case 'O': return 10;
    case 'A': return 9;
    case 'A+': return 9;
    case 'B': return 8;
    case 'B+': return 7;
    case 'C': return 7;
    case 'D': return 6;
    case 'E': return 5;
    case 'P': return 4;
    default: return 0;
  }
}

export function approximateMarksForGrade(grade: string): number {
  const g = String(grade || '').trim().toUpperCase().replace(/\.+$/, '');
  switch (g) {
    case 'O': return 92;
    case 'A+': return 85;
    case 'A': return 82;
    case 'B+': return 75;
    case 'B': return 72;
    case 'C': return 63;
    case 'D': return 54;
    case 'E': return 45;
    case 'P': return 42;
    case 'F':
    case 'FAIL': return 25;
    case 'AB':
    case 'ABS': return 0;
    default: return 50;
  }
}

function resolveScale(regNo?: string, batch?: string): 'old' | 'new' {
  const batchYear = parseBatchSpan(batch)?.startYear || Number(decodeRegNo(regNo).batchYear) || 2024;
  return batchYear < 2024 ? 'old' : 'new';
}

export function gradeFromMarks(
  totalMarks: number,
  regNo = '',
  batch = '',
  isAbsent = false,
): { grade: string; gradePoint: number; status: 'Pass' | 'Fail' | 'AB'; scale: 'old' | 'new' } {
  const scale = resolveScale(regNo, batch);
  if (isAbsent) {
    return { grade: 'AB', gradePoint: 0, status: 'AB', scale };
  }
  const m = Math.max(0, Math.min(100, Number(totalMarks) || 0));
  if (m < 40) {
    return { grade: 'F', gradePoint: 0, status: 'Fail', scale };
  }
  if (scale === 'old') {
    if (m >= 90) return { grade: 'O', gradePoint: 10, status: 'Pass', scale };
    if (m >= 80) return { grade: 'A+', gradePoint: 9, status: 'Pass', scale };
    if (m >= 70) return { grade: 'A', gradePoint: 8, status: 'Pass', scale };
    if (m >= 60) return { grade: 'B+', gradePoint: 7, status: 'Pass', scale };
    if (m >= 50) return { grade: 'B', gradePoint: 6, status: 'Pass', scale };
    if (m >= 45) return { grade: 'C', gradePoint: 5, status: 'Pass', scale };
    return { grade: 'P', gradePoint: 4, status: 'Pass', scale };
  }
  if (m >= 90) return { grade: 'O', gradePoint: 10, status: 'Pass', scale };
  if (m >= 80) return { grade: 'A', gradePoint: 9, status: 'Pass', scale };
  if (m >= 70) return { grade: 'B', gradePoint: 8, status: 'Pass', scale };
  if (m >= 60) return { grade: 'C', gradePoint: 7, status: 'Pass', scale };
  if (m >= 50) return { grade: 'D', gradePoint: 6, status: 'Pass', scale };
  return { grade: 'E', gradePoint: 5, status: 'Pass', scale };
}

export function extractPaperNoFromCode(paperCode?: string): number | null {
  const s = String(paperCode || '').trim().toUpperCase();
  if (!s) return null;
  if (/SEM/i.test(s)) return 6;
  const m = /(\d)$/.exec(s);
  if (m) return Number(m[1]);
  const m2 = /(\d+)$/.exec(s);
  return m2 ? Number(m2[1]) % 10 : null;
}

export function findCatalogPaper(
  courseKey: CourseKey,
  semester: number,
  subject?: string,
  paperNo?: number | null,
): AknuCatalogPaper | undefined {
  const papers = AKNU_CATALOG[courseKey]?.sems?.[semester - 1] || [];
  if (papers.length === 0) return undefined;
  if (subject) {
    const nq = normKey(subject);
    const exact = papers.find((p) => normKey(p.name) === nq);
    if (exact) return exact;
    const partial = papers.find((p) => normKey(p.name).includes(nq) || nq.includes(normKey(p.name)));
    if (partial) return partial;
  }
  if (paperNo && paperNo >= 1) {
    return papers.find((p) => p.no === paperNo) || papers[paperNo - 1];
  }
  return undefined;
}

export function resolvePaperMaxMarks(
  courseKey: CourseKey,
  semester: number,
  subject?: string,
  paperNo?: number | null,
): { maxInternal: number; maxExternal: number; credits: number } {
  const found = findCatalogPaper(courseKey, semester, subject, paperNo);
  if (found) {
    return { maxInternal: found.int, maxExternal: found.ext, credits: found.credits };
  }
  const subj = String(subject || '').toLowerCase();
  if (subj.includes('seminar') || subj.includes('clinical legal education')) {
    return { maxInternal: 0, maxExternal: 100, credits: 2 };
  }
  if (subj.includes('practical training-i ') || subj.includes('drafting') || subj.includes('moot court')) {
    return { maxInternal: 100, maxExternal: 0, credits: 3 };
  }
  if (subj.includes('practical training-ii') || subj.includes('practical training-iii') || subj.includes('ethics') || subj.includes('alternate dispute')) {
    return { maxInternal: 50, maxExternal: 50, credits: 3 };
  }
  return { maxInternal: 25, maxExternal: 75, credits: 6 };
}

export function splitMarksByPaperSpec(
  totalMarks: number,
  spec: { maxInternal: number; maxExternal: number },
  forceZero = false,
): { internalMarks: number; externalMarks: number; totalMarks: number } {
  if (forceZero) return { internalMarks: 0, externalMarks: 0, totalMarks: 0 };
  const clamped = Math.max(0, Math.min(100, Math.round(Number(totalMarks) || 0)));
  if (spec.maxInternal === 0) {
    return {
      internalMarks: 0,
      externalMarks: Math.min(spec.maxExternal, clamped),
      totalMarks: clamped,
    };
  }
  if (spec.maxExternal === 0) {
    return {
      internalMarks: Math.min(spec.maxInternal, clamped),
      externalMarks: 0,
      totalMarks: clamped,
    };
  }
  const intPart = Math.min(spec.maxInternal, Math.round((clamped * spec.maxInternal) / 100));
  const extPart = Math.max(0, Math.min(spec.maxExternal, clamped - intPart));
  return {
    internalMarks: intPart,
    externalMarks: extPart,
    totalMarks: intPart + extPart,
  };
}

export function classifyCgpa(cgpa: number): string {
  if (!cgpa || cgpa <= 0) return 'Not evaluated';
  if (cgpa >= 7.0) return 'Distinction';
  if (cgpa >= 6.0) return 'First Class';
  if (cgpa >= 5.0) return 'Second Class';
  if (cgpa >= 4.0) return 'Pass';
  return 'Fail';
}

export function classifyStudentClass(
  _courseKey: CourseKey,
  cgpa: number,
  arrearsCount: number,
  semestersEntered: number,
): string {
  if (semestersEntered <= 0) return 'Not evaluated';
  if (arrearsCount > 0) return 'Arrears Pending';
  return classifyCgpa(cgpa);
}

export function summarizeStudentPapers(
  papers: PaperResultRecord[],
  course: string,
  regNo: string,
  batch: string,
): {
  semestersEntered: number;
  totalSemesters: number;
  arrearsCount: number;
  cgpa: number;
  percentage: number;
  studentClass: string;
} {
  const cKey = courseKeyOf(course, regNo);
  const totalSemesters = totalSemestersForCourse(cKey, regNo);
  if (papers.length === 0) {
    return {
      semestersEntered: 0,
      totalSemesters,
      arrearsCount: 0,
      cgpa: 0,
      percentage: 0,
      studentClass: 'Not evaluated',
    };
  }
  const semSet = new Set<number>();
  let arrearsCount = 0;
  let totalCredits = 0;
  let weightedPoints = 0;
  for (const p of papers) {
    if (p.semester > 0) semSet.add(p.semester);
    if (p.status !== 'Pass') arrearsCount++;
    const credits = Number(p.credits) || 6;
    totalCredits += credits;
    if (p.status === 'Pass') {
      const gp =
        typeof p.gradePoint === 'number' && p.gradePoint > 0
          ? p.gradePoint
          : gradeFromMarks(p.totalMarks, regNo, batch, false).gradePoint;
      weightedPoints += credits * gp;
    }
  }
  const cgpa = totalCredits > 0 ? Number((weightedPoints / totalCredits).toFixed(2)) : 0;
  const percentage = cgpa > 0 ? Number((cgpa * 10).toFixed(2)) : 0;
  const semestersEntered = semSet.size;
  return {
    semestersEntered,
    totalSemesters,
    arrearsCount,
    cgpa,
    percentage,
    studentClass: classifyStudentClass(cKey, cgpa, arrearsCount, semestersEntered),
  };
}

export function releaseGroupLabel(row: AknuIncomingRow): string {
  const g = String(row.group || '').toUpperCase();
  const t = String(row.title || '').toUpperCase();
  if (g === 'RV' || g === 'REVAL' || /\bREVAL|\bRV\b/.test(t)) return 'Revaluation';
  if (g === 'SUPP' || /\bSUPP|\bBACKLOG/.test(t)) return 'Supplementary';
  return 'Regular';
}

export function classifyAttemptMode(row: AknuIncomingRow, prevNonRvTries: number): AttemptMode {
  const label = releaseGroupLabel(row);
  if (label === 'Revaluation') return 'Revaluation';
  if (label === 'Supplementary' || prevNonRvTries > 0) return 'Supplementary';
  return 'Regular';
}

export function foldAknuRowsToPapers(
  studentId: string,
  regNo: string,
  studentName: string,
  course: string,
  batch: string,
  rows: AknuIncomingRow[],
  existingPapers: PaperResultRecord[] = [],
): {
  papers: PaperResultRecord[];
  added: number;
  updated: number;
  kept: number;
} {
  const cKey = courseKeyOf(course, regNo);
  const prefix = cKey === 'BALLB' ? 'BA' : 'BL';
  const existingById = new Map(existingPapers.map((p) => [p.id, p]));

  // Group incoming rows by paper identity (semester + subject/order)
  const groups = new Map<string, AknuIncomingRow[]>();
  for (const r of rows) {
    const sem = Number(r.semester) || 1;
    const subjKey = normKey(r.subjectName) || `order${r.order || 1}`;
    const gk = `${sem}|${subjKey}`;
    const list = groups.get(gk) || [];
    list.push(r);
    groups.set(gk, list);
  }

  const outPapers: PaperResultRecord[] = [];
  let added = 0;
  let updated = 0;
  let kept = 0;

  for (const [, attempts] of groups.entries()) {
    const first = attempts[0];
    const sem = Number(first.semester) || 1;
    const catalogMatch = findCatalogPaper(cKey, sem, first.subjectName, first.order);
    const paperNo = catalogMatch?.no || first.order || 1;
    const paperCode = `${prefix}${sem}0${paperNo}`;
    const id = `${regNo}-${paperCode}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    const existing = existingById.get(id);

    const spec = resolvePaperMaxMarks(cKey, sem, first.subjectName || catalogMatch?.name, paperNo);
    const credits = Number(first.credits) || spec.credits;

    let chosenAttempt = attempts[attempts.length - 1];
    let clearedThrough: PaperResultRecord['clearedThrough'] = 'Not cleared';
    let clearedDate = 'Not cleared';
    let latestResultDate = '';
    let nonRvTries = 0;
    const histParts: string[] = [];

    for (const att of attempts) {
      const mode = classifyAttemptMode(att, nonRvTries);
      if (mode !== 'Revaluation') nonRvTries++;
      const g = String(att.grade || '').trim().toUpperCase().replace(/\.+$/, '');
      const iso = normalizeResultDateIso(att.date);
      if (iso) latestResultDate = iso;
      const tag = mode === 'Regular' ? 'Reg' : mode === 'Supplementary' ? 'Supp' : 'RV';
      histParts.push(`${g} (${tag}${att.session ? ` ${att.session}` : ''})`);

      const isFailOrAb = g === 'F' || g === 'FAIL' || g === 'AB' || g === 'ABS' || g === 'ABSENT' || g === 'I' || g === 'NC';
      if (!isFailOrAb) {
        chosenAttempt = att;
        clearedThrough = mode;
        clearedDate = att.session || iso || 'Cleared';
      }
    }

    const gClean = String(chosenAttempt.grade || '').trim().toUpperCase().replace(/\.+$/, '');
    const isAb = gClean === 'AB' || gClean === 'ABS' || gClean === 'ABSENT';
    const isFail = !isAb && (gClean === 'F' || gClean === 'FAIL' || gClean === 'I' || gClean === 'NC');
    const status: PaperResultRecord['status'] = isAb ? 'AB' : isFail ? 'Fail' : 'Pass';
    const approx = isAb ? 0 : approximateMarksForGrade(isFail ? 'F' : gClean);
    const split = splitMarksByPaperSpec(approx, spec, isAb);
    const gp = status === 'Pass' ? gradePointForLetter(gClean, resolveScale(regNo, batch)) || gradePointForLetter(gClean, 'old') : 0;

    const record: PaperResultRecord = {
      id,
      ownerId: existing?.ownerId,
      studentId,
      regNo,
      studentName,
      course: normProgramme(course, regNo),
      semester: sem,
      session: chosenAttempt.session || first.session || '',
      paperCode,
      subject: first.subjectName || catalogMatch?.name || `Paper ${paperNo}`,
      internalMarks: split.internalMarks,
      externalMarks: split.externalMarks,
      totalMarks: split.totalMarks,
      credits,
      grade: isAb ? 'AB' : isFail ? 'F' : gClean,
      status,
      clearedThrough,
      clearedDate,
      ...(latestResultDate ? { resultDate: latestResultDate } : existing?.resultDate ? { resultDate: existing.resultDate } : {}),
      attempts: Math.max(attempts.length, existing?.attempts || 1),
      history: histParts.join(' -> '),
      gradePoint: gp,
    };

    outPapers.push(record);
    if (!existing) {
      added++;
    } else if (
      existing.grade !== record.grade ||
      existing.status !== record.status ||
      existing.attempts !== record.attempts ||
      (record.resultDate && existing.resultDate !== record.resultDate)
    ) {
      updated++;
    } else {
      kept++;
    }
  }

  return { papers: outPapers, added, updated, kept };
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
  results: Array<{
    studentId?: string;
    regNo?: string;
    semester: number;
  }>,
  extraSemestersByReg?: Map<string, Set<number>>,
): Map<string, CohortProgressInfo> {
  const semsByStuKey = new Map<string, Set<number>>();
  const addSem = (key: string, sem: number) => {
    if (!key || !Number.isInteger(sem) || sem < 1) return;
    const s = semsByStuKey.get(key) || new Set<number>();
    s.add(sem);
    semsByStuKey.set(key, s);
  };
  for (const r of results) {
    if (r.studentId) addSem(`id:${r.studentId}`, r.semester);
    if (r.regNo) addSem(`reg:${r.regNo.trim().toUpperCase()}`, r.semester);
  }
  if (extraSemestersByReg) {
    for (const [reg, semSet] of extraSemestersByReg.entries()) {
      for (const sem of semSet) addSem(`reg:${reg.trim().toUpperCase()}`, sem);
    }
  }

  const cohortMap = new Map<string, { pub: Set<number>; count: number }>();
  for (const s of students) {
    if (s.deleted || s.transferStatus === 'Transferred Out') continue;
    const ck = canonicalCohortKey(s.course, s.batch, s.regNo);
    if (!ck) continue;
    const entry = cohortMap.get(ck) || { pub: new Set<number>(), count: 0 };
    entry.count++;
    const byId = semsByStuKey.get(`id:${s.id}`);
    const byReg = s.regNo ? semsByStuKey.get(`reg:${s.regNo.trim().toUpperCase()}`) : undefined;
    if (byId) for (const sem of byId) entry.pub.add(sem);
    if (byReg) for (const sem of byReg) entry.pub.add(sem);
    cohortMap.set(ck, entry);
  }

  const out = new Map<string, CohortProgressInfo>();
  for (const [ck, entry] of cohortMap.entries()) {
    const publishedSemesters = Array.from(entry.pub).sort((a, b) => a - b);
    const completedSemester = publishedSemesters.length > 0 ? publishedSemesters[publishedSemesters.length - 1] : 0;
    out.set(ck, {
      completedSemester,
      publishedSemesters,
      totalStudents: entry.count,
    });
  }
  return out;
}

export interface SemesterDiscontinuationSummary {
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
  semesters: SemesterDiscontinuationSummary[];
} {
  const bySem = new Map<number, MinimalPaperForEvaluation[]>();
  for (const p of papers) {
    const sem = Number(p.semester);
    if (!Number.isInteger(sem) || sem < 1) continue;
    const list = bySem.get(sem) || [];
    list.push(p);
    bySem.set(sem, list);
  }

  const sems = Array.from(bySem.keys()).sort((a, b) => a - b);
  const rule9EligibleSemesters: number[] = [];
  const semesters: SemesterDiscontinuationSummary[] = [];
  for (const sem of sems) {
    const semPapers = bySem.get(sem)!;
    const attendedCount = semPapers.filter((p) => p.status !== 'AB').length;
    const allAbsent = semPapers.length > 0 && attendedCount === 0;
    semesters.push({
      semester: sem,
      attendedCount,
      totalPapers: semPapers.length,
      allAbsent,
    });
    if (attendedCount > 0) rule9EligibleSemesters.push(sem);
  }

  if (papers.length === 0) {
    if (options.fetchNotFound && options.allowZeroPaperCohortCheck && (options.cohortCompletedSemester || 0) >= 1) {
      const sem = options.expectedSemester || options.cohortCompletedSemester || 1;
      return {
        discontinued: true,
        reason: `Discontinued — Marked AB in all papers / No result found for Sem ${sem}`,
        semester: sem,
        rule9EligibleSemesters: [],
        semesters: [],
      };
    }
    return { discontinued: false, reason: '', semester: 0, rule9EligibleSemesters: [], semesters: [] };
  }

  const latestSem = sems[sems.length - 1];
  const latestPapers = bySem.get(latestSem) || [];
  const allAbInLatest = latestPapers.length > 0 && latestPapers.every((p) => p.status === 'AB');

  if (allAbInLatest) {
    // Only mark discontinued when no later semester was attended
    const hasLaterAttended = rule9EligibleSemesters.some((s) => s > latestSem);
    if (!hasLaterAttended) {
      return {
        discontinued: true,
        reason: `Discontinued — Marked AB in all papers for Sem ${latestSem}`,
        semester: latestSem,
        rule9EligibleSemesters,
        semesters,
      };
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

export function cleanPhone(raw: unknown): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits.slice(-10);
}

export function cleanDistrict(raw: unknown): string {
  const s = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  const low = s.toLowerCase();
  if (low === 'kkd' || low === 'kakinada dist' || low === 'kakinada district') return 'Kakinada';
  if (low === 'eg' || low === 'e.g' || low === 'east godavari' || low === 'eastgodavari') return 'East Godavari';
  if (low === 'wg' || low === 'west godavari' || low === 'westgodavari') return 'West Godavari';
  if (low === 'konaseema' || low.includes('ambedkar konaseema')) return 'Dr. B.R. Ambedkar Konaseema';
  if (low === 'eluru') return 'Eluru';
  if (low === 'anakapalli') return 'Anakapalli';
  if (low === 'visakhapatnam' || low === 'vizag') return 'Visakhapatnam';
  return s;
}

export function cleanState(raw: unknown): string {
  const s = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!s) return 'Andhra Pradesh';
  const low = s.toLowerCase();
  if (low === 'ap' || low === 'a.p' || low === 'a.p.' || low === 'andhra' || low === 'andhra pradesh') {
    return 'Andhra Pradesh';
  }
  if (low === 'ts' || low === 'telangana') return 'Telangana';
  return s;
}

export function bloodCanon(raw: unknown): string {
  const s = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/POSITIVE|\+VE|POS/g, '+')
    .replace(/NEGATIVE|\-VE|NEG/g, '-');
  if (!s || /^(NA|NIL|NONE|UNKNOWN|-)$/.test(s)) return '';
  if (/^(A|B|AB|O)[+-]$/.test(s)) return s;
  return String(raw ?? '').trim().toUpperCase();
}

export function cleanAdmissionCategory(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const low = s.toLowerCase().replace(/[^a-z]/g, '');
  if (low === 'convener' || low === 'convenor' || low === 'cq' || low === 'cat' || low === 'a' || low === 'categorya') {
    return 'Convener';
  }
  if (low === 'mgt' || low === 'management' || low === 'mq' || low === 'b' || low === 'categoryb') {
    return 'Management';
  }
  if (low === 'spot' || low === 'spotadmission') {
    return 'Spot';
  }
  return s;
}
