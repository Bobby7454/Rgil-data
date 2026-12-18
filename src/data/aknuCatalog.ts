import type { PaperResultRecord, ResultStatus, StudentRecord } from '../types/academic';

export interface CatalogPaper {
  name: string;
  ext: number;
  int: number;
  credits: number;
}

export interface AknuProgrammeCatalog {
  label: string;
  programme: string;
  classes: [number, string][];
  sems: CatalogPaper[][];
}

export type AttemptMode = 'Regular' | 'Supplementary' | 'Revaluation';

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
  courseKey: 'LLB' | 'BALLB';
  batch: string;
  totalStudents: number;
  studentsWithResults: number;
  completedSemester: number;
  publishedSemesters: number[];
  studentCountsBySemester: Record<number, number>;
}

export interface DiscontinuationSemesterDetail {
  semester: number;
  totalPapers: number;
  attendedCount: number;
  absentCount: number;
  allAbsent: boolean;
}

export interface DiscontinuationEvaluation {
  discontinued: boolean;
  reason: string;
  semester: number;
  rule9EligibleSemesters: number[];
  semesters: DiscontinuationSemesterDetail[];
  missedSemesters?: number[];
}

const T = (name: string): CatalogPaper => ({ name, ext: 75, int: 25, credits: 6 });
const SEMINAR: CatalogPaper = {
  name: 'Seminar & Clinical Legal Education',
  ext: 100,
  int: 0,
  credits: 2,
};

const LAST: CatalogPaper[] = [
  { name: 'Practical Training-I (Drafting, Pleading and Conveyancing)', ext: 0, int: 100, credits: 3 },
  {
    name: 'Practical Training-II (Professional Ethics and Professional Accounting System)',
    ext: 50,
    int: 50,
    credits: 3,
  },
  { name: 'Practical Training-III (Alternate Dispute Resolution)', ext: 50, int: 50, credits: 3 },
  { name: 'Practical Training-IV (Moot Court Exercise and Internship)', ext: 0, int: 100, credits: 3 },
  T('Penology and Victimology /or/ Women and Criminal Law (Optional)'),
];

const S3: CatalogPaper[] = [
  T('Property Laws including Transfer of Property Act and Easements Act'),
  T('Labour and Industrial Law-I'),
  T('Company Law'),
  T('Administrative Law'),
  T('Interpretation of Statutes and Principles of Legislation'),
  SEMINAR,
];

const S4: CatalogPaper[] = [
  T('Labour and Industrial Law-II'),
  T('Public International Law'),
  T('Principles of Taxation Law'),
  T('Intellectual Property Rights Litigation'),
  T('Land Laws /or/ Investment Law (Optional)'),
  SEMINAR,
];

const S5: CatalogPaper[] = [
  T('Civil Procedure Code and Limitation Act'),
  T('Law of Crimes-II (Bharatiya Nagarika Suraksha Sanhita, Juvenile Justice Act and Probation of Offenders Act)'),
  T('Law of Evidence (Bharatiya Sakshya Adhiniyam)'),
  T('Banking Law /or/ Insurance Law (Optional)'),
  T('Media Law including Right to Information /or/ International Human Rights (Optional)'),
  SEMINAR,
];

export const AKNU_CATALOG: Record<'LLB' | 'BALLB', AknuProgrammeCatalog> = {
  LLB: {
    label: 'LL.B. (3 Years, 6 semesters)',
    programme: 'LL.B.',
    classes: [
      [7, 'Distinction'],
      [6, 'First Class'],
      [5, 'Second Class'],
      [4, 'Pass'],
    ],
    sems: [
      [
        T('Law of Contracts-I (General Principles of Contract, Secs. 1 to 75, including Specific Relief Act)'),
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
      S3,
      S4,
      S5,
      LAST,
    ],
  },
  BALLB: {
    label: 'B.A. LL.B. (5 Years, 10 semesters)',
    programme: 'B.A. LL.B.',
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
        T('Law of Contracts (General Principles of Contract, Secs. 1 to 75, including Specific Relief Act)'),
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
        { name: 'Local Legal Language (Introduction of Law in Telugu)', ext: 0, int: 100, credits: 6 },
        SEMINAR,
      ],
      S3,
      S4,
      S5,
      LAST,
    ],
  },
};

export const AKNU_RULES: string[] = [
  'Theory papers: 75 external (semester-end) + 25 internal (two tests 15, assignment 5, attendance 5). Seminar & Clinical Legal Education is 100 external (no internal marks). Practical papers follow their specified split.',
  'Pass mark is 40% of the paper. Below 40 is grade F. Absent (AB / ABS) counts as fail.',
  'Credits: 6 per theory paper, 2 for Seminar & Clinical Legal Education, 3 for each Practical Training paper.',
  'SGPA = sum of (credits x grade point) / sum of credits for the semester. CGPA is computed across all semesters, and CGPA x 10 is the overall percentage.',
  'CGPA is calculated from the 2nd semester onwards. A student with any pending failed or absent paper has no overall class until cleared.',
];

export const AKNU_READMISSION_NOTES: string[] = [
  'Rule 3 (Discontinuation): Students who fail to register or remain absent (AB) in all papers of a regular semester are flagged Discontinued until university readmission is granted.',
  'Rule 5 (Break of Study): A one-time break of study up to a maximum of 2 years is permitted with AKNU CDC approval.',
  'Rule 9 (6 June 2023 Clarification): Attending at least one theory or practical paper in a semester establishes promotion eligibility to the next semester.',
  'Readmission Cohort Continuation: A readmitted student continues with the active batch writing that semester in the readmitted Academic Year (e.g., a 2023–26 LL.B. student readmitted to Semester IV in AY 2025–26 continues with the 2024–27 batch).',
];

export const DISCONTINUATION_REASONS: string[] = [
  'Absent in all regular semester examinations (AKNU Rule 3)',
  'Did not register / no hall ticket in regular semester',
  'Break of study requested (AKNU Rule 5 — max 2 years)',
  'Shortage of attendance (detained)',
  'Transferred out on TC to another affiliated college',
  'Discontinued — Administrative / Fee / Personal reasons',
];

export const STUDENT_FORM_HEADERS: Record<string, string> = {
  regNo: 'Register Number',
  admissionNo: 'Admission Number',
  course: 'COURSE',
  batch: 'Batch',
  formEmail: 'Email Address',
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
  passportPhotoUrl: 'LATEST FORMAL PASSPORT-SIZE PHOTOGRAPH WITH WHITE BACKGROUND',
  scholarship: 'ELIGIBLE FOR SCHOLARSHIP? (Yes/No)',
  admissionCategory: 'ADMISSION QUOTA',
  specialCategory: 'SPECIAL CATEGORY',
  allotmentOrderUrl: 'UPLOAD THE ALLOTMENT ORDER (ONLY IF ELIGIBLE FOR SCHOLARSHIP)',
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
  doorStreet: 'Door No & Street',
  areaMandal: 'Area / Mandal',
  interBoardYear: 'Inter Board & Year',
  interGroup: 'Inter Group',
  interPercentage: 'Inter Percentage',
  sscBoardYear: 'SSC Board & Year',
  sscMedium: 'SSC Medium',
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

export const STUDENT_HEADER_RULES: [string, RegExp][] = [
  ['regNo', /^(reg(ister|istration)?n(o|um|umber)?|rollno|htno|regdno)$/],
  ['admissionNo', /^(adm(ission)?n(o|um|umber)?|admno)$/],
  ['lawcetHallTicket', /^(ap)?lawcet(hallticket|ht)(number|no)?$|^cetht$/],
  ['lawcetRank', /^(ap)?lawcetrank$|^cetrank$|^rank$/],
  ['fullName', /^fullname(asperssc)?(incapitalletters)?$|^(studentname|nameof(the)?student|candidatename|name)$/],
  ['degreeCourseName', /^nameofthedegreecourse$|^degreecourse(name)?$/],
  ['course', /^(course|programme|program)$/],
  ['batch', /^(batch|academicyear|year|intake|cohort)$/],
  ['gender', /^(gender|sex)$/],
  ['dob', /^(dob|dateofbirth(ddmmyyyy)?|birthdate)$/],
  ['aadhaarName', /^nameasperaadh(aa|a)r(card)?$|^aadh(aa|a)rname$/],
  ['aadhaarMasked', /^aadh(aa|a)r(number|no|masked)?$|^uid$/],
  ['identificationMarks', /^identificationmar(k)?s|^molesasperssc$/],
  ['apaarId', /^(apaar|apaarid|abcid)$/],
  ['bloodGroup', /^(blood|bloodgroup|bg)$/],
  ['subCaste', /^(subcaste)$/],
  ['caste', /^(caste|category|socialstatus|community)$/],
  ['passportPhotoUrl', /passport.*photo|photograph.*whitebackground|studentphoto|photourl/],
  ['allotmentOrderUrl', /allotmentorder/],
  ['scholarship', /eligibleforscholarship|scholarshipeligible|^(scholarship|feereimbursement|jvd|rtf)$/],
  ['specialCategory', /^(specialcategory|specialcat|reservationcategory|capph|specialquota)/],
  ['admissionCategory', /^(admissionquota|admissioncategory|admcategory|admquota|quota|seatcategory|convener)/],
  ['fatherName', /^father(s)?name/],
  ['motherName', /^mother(s)?name/],
  ['occupation', /^(occupation|fatheroccupation|parentoccupation)$/],
  ['degreeBranch', /^degreebranch(specialization)?$|^degreespecialization$/],
  ['degreeHallTicket', /^degreehallticket(number|no)?$|^degreeht(no)?$/],
  ['degreeCgpaPercentage', /^degreecgpa(percentage)?$|^degreepercentage$|^degreemarks$/],
  ['degreePassedYearMonth', /^degreepassedout(yearmonth|year)?$|^degreeyear$/],
  ['degreeCollegeName', /^degreecollege(name)?$|^degreeinstitution$/],
  ['degreeUniversity', /^(nameofthe)?university$|^degreeuniversity$/],
  ['interOtherBoardName', /^ifotherpleasespecifyyourboardname$|^(inter(mediate)?(diploma)?)otherboard(name)?$/],
  ['interHallTicket', /^intermediate(diploma)?hallticket(number|no)?$|^interhallticket$|^interht$/],
  ['interMarks', /^intermediate(diploma)?cgpa(marks)?$|^intermarks$|^intercgpa$/],
  ['interPassedYearMonth', /^intermediate(diploma)?passedout(yearmonth|year)?$|^interpassedout$/],
  ['interInstitution', /^intermediate(diploma)?college(name)?$|^interinstitution$|^intercollege$/],
  ['interBoardName', /^boardname$|^(inter(mediate)?(diploma)?)board(name)?$/],
  ['interBoardYear', /^(interboard|interyear|interboardyear)$/],
  ['interGroup', /^(intergroup|group)$/],
  ['interPercentage', /^(interpercentage|interpct)$/],
  ['sscOtherBoardName', /^otherthanapstatementionboardname$|^(10th)?sscotherboard(name)?$/],
  ['sscBoardName', /^nameoftheboard$|^(10th)?sscboard(name)?$/],
  ['sscHallTicket', /^(10th)?ssc(hallticket|ht)(number|no)?$/],
  ['sscGpa', /^(10th)?ssc(cgpa|gpa|marks|percentage)/],
  ['sscPassedYearMonth', /^(10th)?sscpassedout(yearmonth|year)?$/],
  ['sscSchool', /^(10th)?sscschool(name)?$|^schoolname$/],
  ['sscBoardYear', /^(sscboard|sscyear|sscboardyear)$/],
  ['sscMedium', /^(sscmedium|medium)$/],
  ['alternateMobile', /^alternatemobile|^whatsapp(number|no)?$|^altmobile$|^altphone$/],
  ['parentMobile', /^(parent|father|guardian)mobile(number|no)?$/],
  ['mobile', /^(mobile|mobileno|mobilenumber|phone|phoneno|studentmobile|contactno|cell)$/],
  ['formEmail', /^emailaddress$|^formemail$/],
  ['email', /^(emailid|email|mail|studentemail)$/],
  ['doorNo', /^doorno$|^houseno$|^hno$/],
  ['street', /^street$/],
  ['areaLocation', /^area(locat(i)?on)?$/],
  ['villageTown', /^village(town)?$|^town$|^city$/],
  ['mandal', /^mandal$/],
  ['doorStreet', /^(doornostreet|address)$/],
  ['areaMandal', /^(areamandal)$/],
  ['district', /^(district|dist)$/],
  ['state', /^(state)$/],
  ['pinCode', /^(pin|pincode|postalcode|zip)$/],
];

const GRADES_NEW: [number, string, number][] = [
  [91, 'O', 10],
  [81, 'A', 9],
  [71, 'B', 8],
  [61, 'C', 7],
  [51, 'D', 6],
  [40, 'E', 5],
];

const GRADES_OLD: [number, string, number][] = [
  [90, 'O', 10],
  [80, 'A+', 9],
  [70, 'A', 8],
  [60, 'B+', 7],
  [55, 'B', 6],
  [50, 'C', 5],
  [40, 'P', 4],
];

export function normKey(v: unknown): string {
  return String(v ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function compact(v: unknown): string {
  return String(v ?? '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]/g, '');
}

function lev(a: string, b: string): number {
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

const DISTRICTS: string[][] = [
  ['Srikakulam'],
  ['Parvathipuram Manyam', 'Parvathipuram', 'Manyam'],
  ['Vizianagaram', 'Vijayanagaram'],
  ['Visakhapatnam', 'Vishakhapatnam', 'Visakapatnam', 'Vishakapatnam', 'Vizag'],
  ['Alluri Sitharama Raju', 'Alluri Sitarama Raju', 'Alluri Seetharama Raju', 'ASR', 'Alluri'],
  ['Anakapalli', 'Anakapalle'],
  ['Kakinada', 'Kakinada Urban'],
  ['East Godavari', 'E Godavari', 'E.G. Dist', 'EG Dist'],
  ['Dr. B.R. Ambedkar Konaseema', 'Ambedkar Konaseema', 'Dr Ambedkar Konaseema', 'Konaseema'],
  ['West Godavari', 'W Godavari', 'WG Dist'],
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
  ['Anantapur', 'Anantapuramu', 'Ananthapur', 'Ananthapuramu'],
  ['Sri Sathya Sai', 'Sri Satya Sai', 'Sathya Sai'],
  ['YSR Kadapa', 'Y.S.R. Kadapa', 'Kadapa', 'Cuddapah', 'YSR'],
  ['Annamayya', 'Annamaiah'],
  ['Chittoor'],
  ['Tirupati'],
];

const STATES: string[][] = [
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

const ADM_CATEGORIES: string[][] = [
  [
    'Convener',
    'LAWCET Convener',
    'Convener (LAWCET)',
    'Category A',
    'Cat A',
    'Cat-A',
    'A Category',
    'A Cat',
    'A-Cat',
    'ACat',
    'Conveners',
  ],
  [
    'Management',
    'Management (Cat-B)',
    'Management Quota',
    'Cat-B',
    'Category B',
    'Cat B',
    'B Category',
    'B Cat',
    'B-Cat',
    'BCat',
  ],
  ['Spot', 'Spot Admission', 'Spot Quota'],
];

const DISTRICT_NOISE = new Set(['district', 'dist', 'distt', 'dt', 'zilla', 'ap', 'andhra', 'pradesh']);

function buildLookupMap(entries: string[][]): Map<string, string> {
  const m = new Map<string, string>();
  for (const row of entries) {
    for (const alias of row) m.set(compact(alias), row[0]);
  }
  return m;
}

const DISTRICT_MAP = buildLookupMap(DISTRICTS);
const STATE_MAP = buildLookupMap(STATES);
const ADM_CAT_MAP = buildLookupMap(ADM_CATEGORIES);

export function cleanDistrict(raw?: string | null): string {
  const t = String(raw || '').trim();
  if (!t) return '';
  const direct = DISTRICT_MAP.get(compact(t));
  if (direct) return direct;
  const key = (t.toLowerCase().replace(/&/g, 'and').match(/[a-z0-9]+/g) || [])
    .filter((w) => !DISTRICT_NOISE.has(w))
    .join('');
  if (key && DISTRICT_MAP.has(key)) return DISTRICT_MAP.get(key) || t;
  if (key.length >= 6) {
    let best = 3;
    let found = '';
    for (const [k, name] of DISTRICT_MAP) {
      if (Math.abs(k.length - key.length) > 2) continue;
      const d = lev(key, k);
      if (d < best) {
        best = d;
        found = name;
      }
    }
    if (found && best <= (key.length >= 12 ? 2 : 1)) return found;
  }
  return t;
}

export function cleanState(raw?: string | null): string {
  const t = String(raw || '').trim();
  if (!t) return '';
  return STATE_MAP.get(compact(t)) || t;
}

export function cleanPhone(raw?: string | null): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  let d = s.replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) return `${d.slice(0, 5)} ${d.slice(5)}`;
  return s;
}

export function bloodCanon(raw?: string | null): string {
  const t = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
  if (!t) return '';
  const m = /^(ab|a|b|o)(\+|-|positive|negative|pos|neg|\+ve|-ve|ve)?$/.exec(t);
  if (!m) return String(raw || '').trim().toUpperCase();
  const sign = m[2] || '';
  return (
    m[1].toUpperCase() +
    (/^(\+|pos)/.test(sign) ? '+' : /^(-|neg)/.test(sign) ? '-' : '')
  );
}

export function cleanAdmissionCategory(raw?: string | null): string {
  const t = String(raw || '').trim();
  if (!t) return '';
  return ADM_CAT_MAP.get(compact(t)) || t;
}

export interface DecodedRegNo {
  batchYear?: string;
  batchLabel?: string;
  courseKey?: 'LLB' | 'BALLB';
  courseDisplay?: string;
  collegeCode?: string;
  summary?: string;
}

export function decodeRegNo(regNo?: string | null): DecodedRegNo {
  const clean = String(regNo || '').replace(/\s+/g, '');
  const m = /^(\d{2})(\d{3})(96|97)(\d{3,6})$/.exec(clean);
  if (!m) return {};
  const startYear = 2000 + Number(m[1]);
  const collegeCode = m[2];
  const courseKey: 'LLB' | 'BALLB' = m[3] === '96' ? 'BALLB' : 'LLB';
  const batchLabel = `${startYear}–${String((startYear + (courseKey === 'BALLB' ? 5 : 3)) % 100).padStart(2, '0')}`;
  const courseDisplay = courseKey === 'BALLB' ? 'B.A. LL.B. (5-Year)' : 'LL.B. (3-Year)';
  const collegeTag = collegeCode === '902' ? 'RGIL' : `College ${collegeCode}`;
  return {
    batchYear: String(startYear),
    batchLabel,
    courseKey,
    courseDisplay,
    collegeCode,
    summary: `${courseDisplay} · ${batchLabel} · ${collegeTag}`,
  };
}

export function courseKeyOf(course?: string | null, regNo?: string | null): 'LLB' | 'BALLB' {
  const p = String(course || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (p.includes('BALLB') || p.includes('5YEAR') || p.includes('5YR')) return 'BALLB';
  if (p.includes('LLB') || p.includes('3YEAR') || p.includes('3YR')) return 'LLB';
  return decodeRegNo(regNo || '').courseKey || 'LLB';
}

export function normProgramme(raw?: string | null, regNo?: string | null): string {
  return courseKeyOf(raw, regNo) === 'BALLB' ? 'B.A. LL.B. (5-Year)' : 'LL.B. (3-Year)';
}

export function totalSemestersForCourse(course?: string | null): number {
  return courseKeyOf(course) === 'BALLB' ? 10 : 6;
}

export function courseSpanYears(course?: string | null): number {
  return courseKeyOf(course) === 'BALLB' ? 5 : 3;
}

export function parseBatchSpan(
  batch?: string | null,
): { startYear: number; endYear: number; span: number } | null {
  const m = /^(\d{4})\s*[-–—]\s*(\d{2,4})$/.exec(String(batch || '').trim());
  if (!m) return null;
  const startYear = Number(m[1]);
  const rawEnd = Number(m[2]);
  const endYear = m[2].length === 2 ? Math.floor(startYear / 100) * 100 + rawEnd : rawEnd;
  const span = endYear - startYear;
  if (!Number.isFinite(startYear) || !Number.isFinite(endYear) || span <= 0 || span > 10) {
    return null;
  }
  return { startYear, endYear, span };
}

export function isBatchValidForCourse(batch?: string | null, course?: string | null): boolean {
  const parsed = parseBatchSpan(batch);
  if (!parsed) return false;
  return parsed.span === courseSpanYears(course);
}

export function formatBatchForStartYear(startYear: number, course?: string | null): string {
  const span = courseSpanYears(course);
  return `${startYear}–${String((startYear + span) % 100).padStart(2, '0')}`;
}

export function normalizeBatchLabel(
  rawBatch?: string | null,
  course?: string | null,
  regNo?: string | null,
): string {
  const clean = String(rawBatch || '').trim();
  if (clean) {
    const parsed = parseBatchSpan(clean.replace(/\s*\/\s*/g, '-'));
    if (parsed) {
      return `${parsed.startYear}–${String(parsed.endYear % 100).padStart(2, '0')}`;
    }
    const yearOnly = /^(20\d{2})$/.exec(clean);
    if (yearOnly) return formatBatchForStartYear(Number(yearOnly[1]), course);
  }
  const decoded = regNo ? decodeRegNo(regNo).batchLabel : undefined;
  return clean || decoded || '';
}

export function normalizeAcademicYear(
  rawAy?: string | null,
  fallbackIsoDate?: string | null,
): string {
  const clean = String(rawAy || '').trim();
  const m = /(20\d{2})\s*[-–—/]\s*(\d{2,4})/.exec(clean);
  if (m) {
    const startYear = Number(m[1]);
    const rawEnd = m[2];
    return `${startYear}-${rawEnd.length === 4 ? rawEnd.slice(-2) : rawEnd.padStart(2, '0')}`;
  }
  const iso = String(fallbackIsoDate || '').trim();
  const dm = /^(20\d{2})-(\d{2})-\d{2}$/.exec(iso);
  if (dm) {
    const y = Number(dm[1]);
    const ayStart = Number(dm[2]) >= 6 ? y : y - 1;
    return `${ayStart}-${String((ayStart + 1) % 100).padStart(2, '0')}`;
  }
  return clean;
}

export function defaultBatchForCourse(course?: string | null): string {
  const now = new Date();
  return formatBatchForStartYear(
    now.getMonth() >= 5 ? now.getFullYear() : now.getFullYear() - 1,
    course,
  );
}

export function generateBatchOptionsForCourse(
  course?: string | null,
  existingBatches: string[] = [],
): string[] {
  const nowYear = new Date().getFullYear();
  const span = courseSpanYears(course);
  const set = new Set<string>();
  for (let start = nowYear + 1; start >= nowYear - 8; start--) {
    set.add(`${start}–${String((start + span) % 100).padStart(2, '0')}`);
  }
  for (const b of existingBatches) {
    const clean = String(b || '').trim();
    if (!clean) continue;
    const parsed = parseBatchSpan(clean);
    if (parsed && parsed.span === span) {
      set.add(`${parsed.startYear}–${String(parsed.endYear % 100).padStart(2, '0')}`);
    }
  }
  return Array.from(set).sort((a, b) => {
    const ya = parseInt(a, 10) || 0;
    const yb = parseInt(b, 10) || 0;
    if (ya !== yb) return yb - ya;
    return b.localeCompare(a);
  });
}

export function generateBatchOptions(existingBatches: string[] = []): string[] {
  const nowYear = new Date().getFullYear();
  const set = new Set<string>();
  for (let start = nowYear + 1; start >= nowYear - 7; start--) {
    set.add(`${start}–${String((start + 3) % 100).padStart(2, '0')}`);
    set.add(`${start}–${String((start + 5) % 100).padStart(2, '0')}`);
  }
  for (const b of existingBatches) {
    const clean = String(b || '').trim();
    if (clean) set.add(clean);
  }
  return Array.from(set).sort((a, b) => {
    const ya = parseInt(a, 10) || 0;
    const yb = parseInt(b, 10) || 0;
    if (ya !== yb) return yb - ya;
    return b.localeCompare(a);
  });
}

export function batchIntakeLabel(batch: string): string {
  const m = /^(\d{4})/.exec(String(batch || '').trim());
  if (!m) return batch;
  const yr = Number(m[1]);
  return `${yr}–${String((yr + 1) % 100).padStart(2, '0')}`;
}

export function currentAcademicSession(): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const now = new Date();
  return `${months[now.getMonth()]} ${now.getFullYear()}`;
}

export function extractPaperNoFromCode(paperCode?: string | null): number | null {
  const m = /(\d)$/.exec(String(paperCode || '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= 9 ? n : null;
}

const STOP_WORDS = new Set(['principles', 'including', 'general', 'paper']);

function subjectTokens(s: string): string[] {
  return (String(s || '').toLowerCase().match(/[a-z]{5,}/g) || []).filter(
    (w) => !STOP_WORDS.has(w),
  );
}

export function findCatalogPaper(
  cKey: 'LLB' | 'BALLB',
  sem: number,
  subjectName?: string | null,
  paperNo?: number | null,
): (CatalogPaper & { no: number }) | null {
  const list = AKNU_CATALOG[cKey]?.sems?.[sem - 1];
  if (!list) return null;
  const q = normKey(subjectName || '');
  if (q.length >= 4) {
    let idx = list.findIndex((p) => normKey(p.name) === q);
    if (idx < 0) {
      idx = list.findIndex((p) => {
        const k = normKey(p.name);
        return k.includes(q) || q.includes(k);
      });
    }
    if (idx < 0) {
      const qt = subjectTokens(subjectName || '');
      let best = 0;
      let tie = false;
      list.forEach((p, i) => {
        const pt = subjectTokens(p.name);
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
    if (idx >= 0) return { ...list[idx], no: idx + 1 };
  }
  const n = Number(paperNo);
  if (n >= 1 && n <= list.length) return { ...list[n - 1], no: n };
  return null;
}

export interface PaperMaxMarksSpec {
  maxInternal: number;
  maxExternal: number;
  maxTotal: number;
  credits: number;
}

export function resolvePaperMaxMarks(
  cKey: 'LLB' | 'BALLB',
  sem: number,
  subjectName?: string | null,
  paperNo?: number | null,
): PaperMaxMarksSpec {
  const subj = String(subjectName || '').toLowerCase();
  if (subj.includes('seminar') && (subj.includes('clinical') || subj.includes('legal'))) {
    return { maxInternal: 0, maxExternal: 100, maxTotal: 100, credits: 2 };
  }
  const paper = findCatalogPaper(cKey, sem, subjectName, paperNo);
  if (paper) {
    return {
      maxInternal: paper.int,
      maxExternal: paper.ext,
      maxTotal: paper.int + paper.ext,
      credits: paper.credits,
    };
  }
  return { maxInternal: 25, maxExternal: 75, maxTotal: 100, credits: 6 };
}

export function splitMarksByPaperSpec(
  total: number,
  spec: PaperMaxMarksSpec,
  isAbsent?: boolean,
): { internalMarks: number; externalMarks: number; totalMarks: number } {
  if (isAbsent) return { internalMarks: 0, externalMarks: 0, totalMarks: 0 };
  const clamped = Math.max(
    0,
    Math.min(spec.maxInternal + spec.maxExternal || 100, Math.round(total)),
  );
  if (spec.maxInternal === 0) return { internalMarks: 0, externalMarks: clamped, totalMarks: clamped };
  if (spec.maxExternal === 0) return { internalMarks: clamped, externalMarks: 0, totalMarks: clamped };
  const totalMax = spec.maxInternal + spec.maxExternal;
  const intVal = Math.min(spec.maxInternal, Math.round((clamped * spec.maxInternal) / totalMax));
  const extVal = Math.min(spec.maxExternal, Math.max(0, clamped - intVal));
  return { internalMarks: intVal, externalMarks: extVal, totalMarks: intVal + extVal };
}

function aknuScaleFor(regNo?: string | null, batch?: string | null): 'old' | 'new' {
  const regDecoded = decodeRegNo(regNo || '');
  const regYear = regDecoded.batchYear ? parseInt(regDecoded.batchYear, 10) : 0;
  const refYear = parseInt(String(batch || ''), 10) || regYear;
  if (refYear && refYear < 2024) return 'old';
  return 'new';
}

export function gradeFromMarks(
  total: number,
  regNo?: string | null,
  batch?: string | null,
  isAbsent = false,
): { grade: string; gradePoint: number; status: ResultStatus; scale: 'old' | 'new' } {
  const scale = aknuScaleFor(regNo, batch);
  if (isAbsent) return { grade: 'AB', gradePoint: 0, status: 'AB', scale };
  const marks = Math.max(0, Math.min(100, Number(total) || 0));
  if (marks < 40) return { grade: 'F', gradePoint: 0, status: 'Fail', scale };
  const table = scale === 'old' ? GRADES_OLD : GRADES_NEW;
  const hit = table.find(([min]) => marks >= min) || table[table.length - 1];
  return { grade: hit[1], gradePoint: hit[2], status: 'Pass', scale };
}

export function gradePointForLetter(letter: string, scale: 'old' | 'new' = 'new'): number {
  const g = String(letter || '')
    .trim()
    .toUpperCase()
    .replace(/\.+$/, '');
  if (!g || g === 'F' || g === 'FAIL' || g === 'AB' || g === 'ABS' || g === 'ABSENT') return 0;
  const primary = scale === 'old' ? GRADES_OLD : GRADES_NEW;
  const secondary = scale === 'old' ? GRADES_NEW : GRADES_OLD;
  const hit = primary.find((x) => x[1] === g) || secondary.find((x) => x[1] === g);
  return hit ? hit[2] : 0;
}

export function approximateMarksForGrade(letter: string): number {
  const map: Record<string, number> = {
    O: 94,
    'A+': 85,
    A: 84,
    'B+': 65,
    B: 74,
    C: 64,
    D: 55,
    E: 46,
    P: 44,
    F: 28,
    AB: 0,
    ABS: 0,
  };
  return (
    map[
      String(letter || '')
        .trim()
        .toUpperCase()
        .replace(/\.+$/, '')
    ] ?? 0
  );
}

export function classifyCgpa(cgpa: number): string {
  const score = Number(Number(cgpa || 0).toFixed(2));
  if (score >= 7) return 'Distinction';
  if (score >= 6) return 'First Class';
  if (score >= 5) return 'Second Class';
  if (score >= 4) return 'Pass';
  return 'Fail';
}

export function classifyStudentClass(
  _cKey: 'LLB' | 'BALLB',
  cgpa: number,
  arrearsCount: number,
  semestersEntered: number,
): string {
  const score = Number(Number(cgpa || 0).toFixed(2));
  if (semestersEntered <= 0 && score <= 0) return 'Not evaluated';
  if (arrearsCount > 0) return 'Fail';
  if (score <= 0) return 'Not evaluated';
  return classifyCgpa(score);
}

export function summarizeStudentPapers(
  papers: PaperResultRecord[],
  course: string,
  regNo?: string | null,
  batch?: string | null,
): {
  semestersEntered: number;
  totalSemesters: number;
  arrearsCount: number;
  cgpa: number;
  percentage: number;
  studentClass: string;
} {
  const cKey = courseKeyOf(course, regNo);
  const totalSemesters = totalSemestersForCourse(course);
  const semSet = new Set<number>();
  let totalCredits = 0;
  let weightedPoints = 0;
  let arrearsCount = 0;
  for (const p of papers) {
    if (p.semester >= 1) semSet.add(p.semester);
    if (p.status !== 'Pass') {
      arrearsCount++;
    } else {
      const gp =
        typeof p.gradePoint === 'number' && p.gradePoint > 0
          ? p.gradePoint
          : gradeFromMarks(p.totalMarks, regNo, batch, false).gradePoint;
      totalCredits += p.credits;
      weightedPoints += p.credits * gp;
    }
  }
  const semestersEntered = semSet.size;
  const cgpa = totalCredits > 0 ? Number(Math.min(10, weightedPoints / totalCredits).toFixed(2)) : 0;
  const percentage = cgpa > 0 ? Number((cgpa * 10).toFixed(2)) : 0;
  const studentClass = classifyStudentClass(cKey, cgpa, arrearsCount, semestersEntered);
  return { semestersEntered, totalSemesters, arrearsCount, cgpa, percentage, studentClass };
}

export function releaseGroupLabel(row: { group?: string | null; title?: string | null }): string {
  const grp = String(row.group || '').toLowerCase();
  const title = String(row.title || '').toLowerCase();
  if (grp.includes('rv') || grp.includes('reval') || /\b(rv|revaluation)\b/i.test(title)) {
    return 'Revaluation';
  }
  if (grp.includes('regularandbacklog') || /regular\s*(&|and)\s*backlog/i.test(title)) {
    return 'Regular & Backlog';
  }
  if (grp.includes('supp') || grp.includes('backlog') || /\b(supp|supplementary|backlog)\b/i.test(title)) {
    return 'Supplementary / Backlog';
  }
  return 'Regular';
}

export function classifyAttemptMode(
  row: { group?: string | null; title?: string | null },
  priorNonRvAttempts: number,
): AttemptMode {
  const grp = String(row.group || '').toLowerCase();
  const title = String(row.title || '').toLowerCase();
  if (grp.includes('rv') || grp.includes('reval') || /\b(rv|revaluation)\b/i.test(title)) {
    return 'Revaluation';
  }
  if (grp.includes('regularandbacklog') || /regular\s*(&|and)\s*backlog/i.test(title)) {
    return priorNonRvAttempts === 0 ? 'Regular' : 'Supplementary';
  }
  if (grp.includes('supp') || grp.includes('backlog') || /\b(supp|supplementary|backlog)\b/i.test(title)) {
    return 'Supplementary';
  }
  return priorNonRvAttempts === 0 ? 'Regular' : 'Supplementary';
}

function shortMode(mode: AttemptMode): string {
  if (mode === 'Regular') return 'Reg';
  if (mode === 'Revaluation') return 'RV';
  return 'Supp';
}

export function foldAknuRowsToPapers(
  studentId: string,
  regNo: string,
  studentName: string,
  course: string,
  batch: string,
  rows: AknuIncomingRow[],
  existingPapers: PaperResultRecord[],
): { papers: PaperResultRecord[]; added: number; updated: number; kept: number } {
  const cKey = courseKeyOf(course, regNo);
  const prefix = cKey === 'BALLB' ? 'BA' : 'BL';
  const scale = aknuScaleFor(regNo, batch);

  interface AttemptEntry {
    mode: AttemptMode;
    grade: string;
    session: string;
    date: string;
    status: ResultStatus;
    gp: number;
  }

  interface FoldBucket {
    semester: number;
    subjectName: string;
    order: number | null;
    credits: number | null;
    attempts: AttemptEntry[];
  }

  const buckets = new Map<string, FoldBucket>();
  const bucketOrder: string[] = [];

  for (const r of rows) {
    const sem = r.semester || 1;
    const cat = findCatalogPaper(cKey, sem, r.subjectName, r.order);
    const key = cat
      ? `${sem}|no:${cat.no}`
      : `${sem}|${normKey(r.subjectName) || `ord:${r.order || 1}`}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        semester: sem,
        subjectName: r.subjectName || cat?.name || `Paper ${r.order || 1}`,
        order: cat?.no ?? r.order ?? null,
        credits: r.credits ?? cat?.credits ?? null,
        attempts: [],
      };
      buckets.set(key, b);
      bucketOrder.push(key);
    }
    const mode = classifyAttemptMode(
      r,
      b.attempts.filter((a) => a.mode !== 'Revaluation').length,
    );
    const g = String(r.grade || '')
      .trim()
      .toUpperCase()
      .replace(/\.+$/, '');
    const isAb = g === 'AB' || g === 'ABS' || g === 'ABSENT';
    const isFail = isAb || g === 'F' || g === 'FAIL' || g === 'NC' || g === 'I';
    const gp = isFail ? 0 : gradePointForLetter(g, scale) || gradePointForLetter(g, 'old');
    const status: ResultStatus = isAb ? 'AB' : isFail || gp === 0 ? 'Fail' : 'Pass';
    b.attempts.push({
      mode,
      grade: isAb ? 'AB' : g || 'F',
      session: r.session || '',
      date: r.date || '',
      status,
      gp,
    });
  }

  const papers: PaperResultRecord[] = [];
  let added = 0;
  let updated = 0;
  let kept = 0;

  bucketOrder.forEach((key, idx) => {
    const b = buckets.get(key)!;
    const cat = findCatalogPaper(cKey, b.semester, b.subjectName, b.order);
    const paperNo = cat?.no ?? b.order ?? idx + 1;
    const paperCode = `${prefix}${b.semester}0${paperNo}`;
    const existing = existingPapers.find(
      (e) =>
        e.semester === b.semester &&
        (e.paperCode.toLowerCase() === paperCode.toLowerCase() ||
          normKey(e.subject) === normKey(b.subjectName)),
    );
    const spec = resolvePaperMaxMarks(cKey, b.semester, b.subjectName, paperNo);
    const firstPass = b.attempts.find((a) => a.status === 'Pass');
    const latest = b.attempts[b.attempts.length - 1];
    const winning = firstPass || latest;

    if (existing && existing.status === 'Pass' && winning.status !== 'Pass') {
      kept++;
      papers.push(existing);
      return;
    }

    const history = b.attempts
      .map((a) => `${a.grade} (${shortMode(a.mode)}${a.session ? ` ${a.session}` : ''})`)
      .join(' → ');

    let internalMarks = 0;
    let externalMarks = 0;
    let totalMarks = 0;
    if (
      existing &&
      existing.grade === winning.grade &&
      existing.status === winning.status &&
      existing.totalMarks > 0 &&
      !(spec.maxInternal === 0 && existing.internalMarks > 0)
    ) {
      internalMarks = existing.internalMarks;
      externalMarks = existing.externalMarks;
      totalMarks = existing.totalMarks;
      kept++;
    } else {
      const split = splitMarksByPaperSpec(
        winning.status === 'AB' ? 0 : approximateMarksForGrade(winning.grade),
        spec,
        winning.status === 'AB',
      );
      internalMarks = split.internalMarks;
      externalMarks = split.externalMarks;
      totalMarks = split.totalMarks;
      if (existing) updated++;
      else added++;
    }

    const id = existing?.id || `${regNo}-${paperCode}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    papers.push({
      id,
      ownerId: existing?.ownerId,
      studentId,
      regNo,
      studentName,
      course,
      semester: b.semester,
      session: winning.session || latest.session || existing?.session || currentAcademicSession(),
      paperCode: existing?.paperCode || paperCode,
      subject: b.subjectName || cat?.name || existing?.subject || `Paper ${paperNo}`,
      internalMarks,
      externalMarks,
      totalMarks,
      credits: b.credits || spec.credits,
      grade: winning.grade,
      status: winning.status,
      clearedThrough: firstPass ? firstPass.mode : 'Not cleared',
      clearedDate: firstPass ? firstPass.session || firstPass.date || 'Cleared' : 'Not cleared',
      attempts: b.attempts.length,
      history,
      gradePoint: winning.gp,
    });
  });

  return { papers, added, updated, kept };
}

function normalizeStudentMatchKey(value?: string | null): string {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .toUpperCase();
}

export function canonicalCohortKey(
  course?: string | null,
  batch?: string | null,
  regNo?: string | null,
): string {
  const rawBatch = String(batch || '').trim();
  const parsed = parseBatchSpan(rawBatch);
  const normBatch = parsed
    ? `${parsed.startYear}-${parsed.endYear}`
    : rawBatch.replace(/[–—]/g, '-').replace(/\s+/g, '');
  if (!normBatch) return '';
  return `${courseKeyOf(course, regNo)}::${normBatch}`;
}

export function computeCohortProgressMap(
  students: Array<{
    id?: string;
    regNo?: string;
    course?: string;
    batch?: string;
    deleted?: boolean;
    transferStatus?: string;
  }>,
  results: Array<{ studentId?: string; regNo?: string; semester: number }>,
  extraSemestersByReg?: Map<string, Set<number>>,
): Map<string, CohortProgressInfo> {
  const semsByKey = new Map<string, Set<number>>();
  const addSem = (key: string, sem: number) => {
    if (!key || !Number.isFinite(sem) || sem < 1 || sem > 10) return;
    let set = semsByKey.get(key);
    if (!set) {
      set = new Set<number>();
      semsByKey.set(key, set);
    }
    set.add(sem);
  };

  for (const r of results) {
    const sem = Number(r.semester) || 0;
    if (sem < 1 || sem > 10) continue;
    if (r.studentId) addSem(`id:${normalizeStudentMatchKey(r.studentId)}`, sem);
    if (r.regNo) addSem(`reg:${normalizeStudentMatchKey(r.regNo)}`, sem);
  }

  if (extraSemestersByReg) {
    for (const [reg, semSet] of extraSemestersByReg.entries()) {
      const k = `reg:${normalizeStudentMatchKey(reg)}`;
      for (const sem of semSet) addSem(k, sem);
    }
  }

  const buckets = new Map<
    string,
    {
      cohortKey: string;
      courseKey: 'LLB' | 'BALLB';
      batch: string;
      totalStudents: number;
      studentsWithResults: number;
      semCounts: Map<number, number>;
    }
  >();

  for (const s of students) {
    if (s.deleted || s.transferStatus === 'Transferred Out') continue;
    const cKeyStr = canonicalCohortKey(s.course, s.batch, s.regNo);
    if (!cKeyStr) continue;
    let bucket = buckets.get(cKeyStr);
    if (!bucket) {
      bucket = {
        cohortKey: cKeyStr,
        courseKey: courseKeyOf(s.course, s.regNo),
        batch: String(s.batch || '').trim(),
        totalStudents: 0,
        studentsWithResults: 0,
        semCounts: new Map<number, number>(),
      };
      buckets.set(cKeyStr, bucket);
    }
    bucket.totalStudents++;
    const maxCourseSem = bucket.courseKey === 'BALLB' ? 10 : 6;
    const stuSems = new Set<number>();
    const idSems = s.id ? semsByKey.get(`id:${normalizeStudentMatchKey(s.id)}`) : undefined;
    const regSems = s.regNo ? semsByKey.get(`reg:${normalizeStudentMatchKey(s.regNo)}`) : undefined;
    if (idSems) {
      for (const sem of idSems) {
        if (sem >= 1 && sem <= maxCourseSem) stuSems.add(sem);
      }
    }
    if (regSems) {
      for (const sem of regSems) {
        if (sem >= 1 && sem <= maxCourseSem) stuSems.add(sem);
      }
    }
    if (stuSems.size > 0) {
      bucket.studentsWithResults++;
      for (const sem of stuSems) {
        bucket.semCounts.set(sem, (bucket.semCounts.get(sem) || 0) + 1);
      }
    }
  }

  const out = new Map<string, CohortProgressInfo>();
  for (const [key, b] of buckets.entries()) {
    const studentCountsBySemester: Record<number, number> = {};
    let highestObservedSem = 0;
    for (const [sem, cnt] of b.semCounts.entries()) {
      studentCountsBySemester[sem] = cnt;
      if (sem > highestObservedSem) highestObservedSem = sem;
    }
    const publishedSemesters: number[] = [];
    if (b.studentsWithResults >= 2) {
      const sortedSems = Array.from(b.semCounts.keys()).sort((a, bSem) => a - bSem);
      for (const sem of sortedSems) {
        const cnt = b.semCounts.get(sem) || 0;
        if (
          b.studentsWithResults >= 5
            ? cnt >= Math.max(3, Math.ceil(b.studentsWithResults * 0.5))
            : cnt >= 2 || (cnt >= 1 && sem < highestObservedSem)
        ) {
          publishedSemesters.push(sem);
        }
      }
    }
    const completedSemester = publishedSemesters.length > 0 ? Math.max(...publishedSemesters) : 0;
    out.set(key, {
      cohortKey: b.cohortKey,
      courseKey: b.courseKey,
      batch: b.batch,
      totalStudents: b.totalStudents,
      studentsWithResults: b.studentsWithResults,
      completedSemester,
      publishedSemesters,
      studentCountsBySemester,
    });
  }
  return out;
}

function formatMissedSemestersLabel(missed: number[]): string {
  if (missed.length === 0) return '';
  if (missed.length === 1) return `Semester ${missed[0]}`;
  if (missed.every((sem, idx) => idx === 0 || sem === missed[idx - 1] + 1)) {
    return `Semesters ${missed[0]}–${missed[missed.length - 1]}`;
  }
  return `Semesters ${missed.join(', ')}`;
}

export function evaluateStudentDiscontinuation(
  papers: Array<Pick<PaperResultRecord, 'semester' | 'status' | 'grade'>>,
  options?: {
    isRegularBatchCheck?: boolean;
    fetchNotFound?: boolean;
    expectedSemester?: number;
    cohortCompletedSemester?: number;
    cohortPublishedSemesters?: number[];
    batchLabel?: string;
    totalSemesters?: number;
    readmittedSemester?: number;
    allowZeroPaperCohortCheck?: boolean;
  },
): DiscontinuationEvaluation {
  const bySem = new Map<number, Array<Pick<PaperResultRecord, 'semester' | 'status' | 'grade'>>>();
  for (const p of papers) {
    if (!p.semester || p.semester < 1) continue;
    const list = bySem.get(p.semester) || [];
    list.push(p);
    bySem.set(p.semester, list);
  }

  const semesters: DiscontinuationSemesterDetail[] = Array.from(bySem.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([semester, list]) => {
      const absentCount = list.filter((p) => p.status === 'AB' || p.grade === 'AB').length;
      const attendedCount = list.length - absentCount;
      return {
        semester,
        totalPapers: list.length,
        attendedCount,
        absentCount,
        allAbsent: list.length > 0 && attendedCount === 0,
      };
    });

  const rule9EligibleSemesters = semesters.filter((s) => !s.allAbsent).map((s) => s.semester);
  const readmittedSem = Number(options?.readmittedSemester) || 0;
  const allAbSem = semesters.find(
    (s) => s.allAbsent && (!readmittedSem || s.semester >= readmittedSem),
  );
  if (allAbSem) {
    return {
      discontinued: true,
      reason: `Absent (AB) in all ${allAbSem.totalPapers} paper(s) of Semester ${allAbSem.semester} (AKNU Rule 3)`,
      semester: allAbSem.semester,
      rule9EligibleSemesters,
      semesters,
    };
  }

  if (options?.isRegularBatchCheck) {
    if (options.fetchNotFound && semesters.length === 0) {
      return {
        discontinued: true,
        reason: options.expectedSemester
          ? `No AKNU exam results published for regular Semester ${options.expectedSemester} (AKNU Rule 3)`
          : 'No AKNU exam results found in regular batch check (AKNU Rule 3)',
        semester: options.expectedSemester || 0,
        rule9EligibleSemesters,
        semesters,
      };
    }
    if (
      options.expectedSemester &&
      options.expectedSemester > 0 &&
      !bySem.has(options.expectedSemester)
    ) {
      return {
        discontinued: true,
        reason: `No results recorded for expected regular Semester ${options.expectedSemester} (AKNU Rule 3)`,
        semester: options.expectedSemester,
        rule9EligibleSemesters,
        semesters,
      };
    }
  }

  const courseCap =
    options?.totalSemesters && options.totalSemesters > 0 ? options.totalSemesters : 10;
  const publishedList = (options?.cohortPublishedSemesters || [])
    .filter((s) => Number.isFinite(s) && s >= 1 && s <= courseCap)
    .sort((a, b) => a - b);
  const cohortSem = Math.min(
    courseCap,
    Math.max(Number(options?.cohortCompletedSemester) || 0, ...publishedList, 0),
  );

  if (cohortSem > 0) {
    const studentMaxSem = semesters.length > 0 ? semesters[semesters.length - 1].semester : 0;
    const batchTag = options?.batchLabel ? `Batch ${options.batchLabel}` : 'Cohort';
    if (studentMaxSem > 0 && studentMaxSem < courseCap) {
      const minCheckSem = Math.max(studentMaxSem + 1, readmittedSem || 1);
      if (cohortSem >= minCheckSem) {
        const missedSemesters = (
          publishedList.length > 0
            ? publishedList.filter((s) => s >= minCheckSem && s <= cohortSem)
            : Array.from(
                { length: cohortSem - minCheckSem + 1 },
                (_, idx) => minCheckSem + idx,
              )
        ).filter((s) => !bySem.has(s));

        if (missedSemesters.length > 0) {
          return {
            discontinued: true,
            reason: `Did not appear for ${formatMissedSemestersLabel(missedSemesters)} (${batchTag} progressed to Semester ${cohortSem} · AKNU Rule 3)`,
            semester: missedSemesters[0],
            rule9EligibleSemesters,
            semesters,
            missedSemesters,
          };
        }
      }
    } else if (
      studentMaxSem === 0 &&
      options?.allowZeroPaperCohortCheck &&
      cohortSem >= (readmittedSem || 1)
    ) {
      const firstMissed = readmittedSem || 1;
      const candidateSems =
        publishedList.length > 0
          ? publishedList.filter((s) => s >= firstMissed && s <= cohortSem)
          : Array.from(
              { length: cohortSem - firstMissed + 1 },
              (_, idx) => firstMissed + idx,
            );
      return {
        discontinued: true,
        reason: `No exam results recorded (${batchTag} progressed to Semester ${cohortSem} · AKNU Rule 3)`,
        semester: candidateSems[0] || firstMissed,
        rule9EligibleSemesters,
        semesters,
        missedSemesters: candidateSems,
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
