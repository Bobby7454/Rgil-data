import type { PaperResultRecord, StudentRecord, SyncLogRecord } from '../types/academic';

const FIRST_NAMES_MALE = [
  'Srinivasa', 'Karthikeya', 'Satyanarayana', 'Venkata', 'Pavan', 'Ramesh', 'Suresh',
  'Prakash', 'Narasimha', 'Subrahmanyam', 'Rajesh', 'Mahesh', 'Harsha', 'Chaitanya',
  'Kiran', 'Ganesh', 'Vamsi', 'Srikanth', 'Naveen', 'Surya', 'Bharath', 'Aditya',
  'Tarun', 'Praveen', 'Kishore', 'Mohan', 'Ramakrishna', 'Gopal', 'Anil', 'Deepak',
];

const FIRST_NAMES_FEMALE = [
  'Padmavathi', 'Naga Lakshmi', 'Harika', 'Rajeswari', 'Anusha', 'Swathi', 'Divya',
  'Sireesha', 'Mounika', 'Bhavani', 'Keerthi', 'Lavanya', 'Jyothi', 'Sravani',
  'Pravallika', 'Tejaswi', 'Yamini', 'Roja', 'Kalyani', 'Deepthi', 'Sailaja',
  'Madhavi', 'Padma', 'Sandhya', 'Renuka', 'Gayathri', 'Vijaya', 'Alekhya', 'Sindhu', 'Kavya',
];

const LAST_NAMES = [
  'Rao', 'Devi', 'Varma', 'Lakshmi', 'Chowdary', 'Reddy', 'Naidu', 'Sastry',
  'Murthy', 'Raju', 'Prasad', 'Babu', 'Kalyan', 'Kiran', 'Sharma', 'Goud',
  'Patnaik', 'Chakravarthy', 'Acharya', 'Nandan', 'Sekhar', 'Kumar', 'Teja', 'Bhanu',
];

const MANDALS = [
  'Kakinada Urban', 'Kakinada Rural', 'Peddapuram', 'Samalkot', 'Rajahmundry Urban',
  'Amalapuram', 'Ramachandrapuram', 'Tuni', 'Pithapuram', 'Mandapeta',
  'Bhimavaram', 'Tanuku', 'Anakapalli', 'Madhurawada', 'Kovvur',
];

const LAW_SUBJECTS: { sem: number; code: string; title: string; credits: number }[] = [
  { sem: 1, code: 'BL101', title: 'Law of Contract – I', credits: 5 },
  { sem: 1, code: 'BL102', title: 'Law of Torts & Consumer Protection', credits: 5 },
  { sem: 1, code: 'BL103', title: 'Constitutional Law – I', credits: 5 },
  { sem: 1, code: 'BL104', title: 'Family Law – I', credits: 4 },
  { sem: 1, code: 'BL105', title: 'Legal Method & Research', credits: 4 },
  { sem: 1, code: 'BL106', title: 'English & Legal Language', credits: 5 },

  { sem: 2, code: 'BL201', title: 'Law of Contract – II', credits: 5 },
  { sem: 2, code: 'BL202', title: 'Indian Penal Code', credits: 5 },
  { sem: 2, code: 'BL203', title: 'Family Law – II', credits: 5 },
  { sem: 2, code: 'BL204', title: 'Law of Property', credits: 5 },
  { sem: 2, code: 'BL205', title: 'Public International Law', credits: 4 },
  { sem: 2, code: 'BL206', title: 'Legal Ethics & Advocacy', credits: 4 },

  { sem: 3, code: 'BL301', title: 'Constitutional Law – II', credits: 5 },
  { sem: 3, code: 'BL302', title: 'Law of Crimes – II (BNS)', credits: 5 },
  { sem: 3, code: 'BL303', title: 'Property Law & Easement', credits: 5 },
  { sem: 3, code: 'BL304', title: 'Taxation Law', credits: 5 },
  { sem: 3, code: 'BL305', title: 'Banking & Insurance Law', credits: 4 },
  { sem: 3, code: 'BL306', title: 'Alternative Dispute Resolution', credits: 4 },

  { sem: 4, code: 'BL401', title: 'Jurisprudence & Legal Theory', credits: 5 },
  { sem: 4, code: 'BL402', title: 'Law of Evidence', credits: 5 },
  { sem: 4, code: 'BL403', title: 'Interpretation of Statutes', credits: 5 },
  { sem: 4, code: 'BL404', title: 'Human Rights Law', credits: 5 },
  { sem: 4, code: 'BL405', title: 'Cyber & Information Law', credits: 4 },
  { sem: 4, code: 'BL406', title: 'Moot Court & Pre-Trial Prep', credits: 4 },

  { sem: 5, code: 'BL501', title: 'Jurisprudence', credits: 5 },
  { sem: 5, code: 'BL502', title: 'Criminal Procedure Code', credits: 5 },
  { sem: 5, code: 'BL503', title: 'Administrative Law', credits: 5 },
  { sem: 5, code: 'BL504', title: 'Labour Law I', credits: 4 },
  { sem: 5, code: 'BL505', title: 'Intellectual Property Rights', credits: 4 },
  { sem: 5, code: 'BL506', title: 'Land Laws & Tenancy', credits: 5 },

  { sem: 6, code: 'BL601', title: 'Law of Evidence', credits: 5 },
  { sem: 6, code: 'BL602', title: 'Civil Procedure Code & Limitation Act', credits: 5 },
  { sem: 6, code: 'BL603', title: 'Company Law', credits: 5 },
  { sem: 6, code: 'BL604', title: 'Labour Law II', credits: 4 },
  { sem: 6, code: 'BL605', title: 'Environmental Law', credits: 4 },
  { sem: 6, code: 'BL606', title: 'Drafting, Pleading & Conveyancing', credits: 5 },
];

function computeGrade(marks: number, status: 'Pass' | 'Fail' | 'AB'): string {
  if (status === 'AB') return 'AB';
  if (status === 'Fail' || marks < 40) return 'F';
  if (marks >= 90) return 'O';
  if (marks >= 80) return 'A+';
  if (marks >= 70) return 'A';
  if (marks >= 60) return 'B+';
  if (marks >= 50) return 'B';
  return 'C';
}

function buildCohortArray<T>(counts: [T, number][]): T[] {
  const arr: T[] = [];
  for (const [val, count] of counts) {
    for (let i = 0; i < count; i++) arr.push(val);
  }
  return arr;
}

export function generateBaselineStudents(): StudentRecord[] {
  // Exact 482 distribution across 5 cohorts
  const cohortSpecs = [
    { course: 'B.A. LL.B. (5-Year)', batch: '2021–26', count: 86, arrears: 8, status: 'Final' as const, regPrefix: '21082', sems: 6, totalSems: 6 },
    { course: 'LL.B. (3-Year)', batch: '2023–26', count: 118, arrears: 16, status: 'Final' as const, regPrefix: '23082', sems: 6, totalSems: 6 },
    { course: 'B.A. LL.B. (5-Year)', batch: '2022–27', count: 78, arrears: 14, status: 'Provisional' as const, regPrefix: '22082', sems: 4, totalSems: 6 },
    { course: 'B.A. LL.B. (5-Year)', batch: '2023–28', count: 76, arrears: 7, status: 'Final' as const, regPrefix: '23083', sems: 4, totalSems: 6 },
    { course: 'LL.B. (3-Year)', batch: '2024–27', count: 124, arrears: 23, status: 'Provisional' as const, regPrefix: '24082', sems: 2, totalSems: 6 },
  ];

  // Exact demographic arrays (length 482) matching Analytics Report
  const castes = buildCohortArray<string>([
    ['OC', 142], ['BC-B', 111], ['SC', 88], ['BC-A', 64], ['BC-D', 48], ['ST', 29],
  ]);
  const districts = buildCohortArray<string>([
    ['Kakinada', 168], ['East Godavari', 114], ['Konaseema', 87],
    ['West Godavari', 52], ['Visakhapatnam', 37], ['Anakapalli', 24],
  ]);
  const admissionCats = buildCohortArray<string>([
    ['LAWCET Convener', 326], ['Management Quota', 112], ['Spot Admission', 31], ['EWS Quota', 13],
  ]);
  const scholarships = buildCohortArray<string>([
    ['Post-Matric (JVD)', 246], ['Self-Financed', 194], ['Merit / Bar Council', 42],
  ]);
  const bloodGroups = buildCohortArray<string>([
    ['O+', 164], ['B+', 132], ['A+', 98], ['AB+', 44], ['O-', 24], ['B-', 12], ['A-', 8],
  ]);

  // Exact CGPA bands for non-arrear students (414): 42 (9.0+), 138 (8.0-8.9), 164 (7.0-7.9), 70 (6.0-6.9)
  const cleanCgpas: number[] = [];
  for (let i = 0; i < 42; i++) cleanCgpas.push(Number((9.02 + ((i * 7) % 45) / 100).toFixed(2)));
  for (let i = 0; i < 138; i++) cleanCgpas.push(Number((8.0 + ((i * 11) % 95) / 100).toFixed(2)));
  for (let i = 0; i < 164; i++) cleanCgpas.push(Number((7.0 + ((i * 13) % 95) / 100).toFixed(2)));
  for (let i = 0; i < 70; i++) cleanCgpas.push(Number((6.05 + ((i * 9) % 90) / 100).toFixed(2)));

  // Featured records pinned to exact register numbers
  const featuredByReg: Record<string, Partial<StudentRecord>> = {
    '21082014': {
      fullName: 'Srinivasa Rao',
      admissionNo: 'RGIL/2021/014',
      course: 'B.A. LL.B. (5-Year)',
      batch: '2021–26',
      status: 'Final',
      cgpa: 9.42,
      percentage: 89.49,
      studentClass: 'Distinction',
      semestersEntered: 6,
      totalSemesters: 6,
      arrearsCount: 0,
      lawcetHallTicket: '2104889120',
      lawcetRank: 142,
      admissionCategory: 'LAWCET Convener',
      scholarship: 'Post-Matric (JVD)',
      gender: 'Male',
      dob: '14 Aug 2003',
      dobMonth: 8,
      dobDay: 14,
      age: 22,
      bloodGroup: 'O+',
      caste: 'OC',
      subCaste: 'Kapu',
      aadhaarMasked: 'XXXX XXXX 4821',
      apaarId: '3910 4821 9042',
      fatherName: 'Venkata Subba Rao',
      motherName: 'Lakshmi Narasamma',
      parentMobile: '98480 33190',
      occupation: 'State Government Employee',
      doorStreet: '12-4-18, Ramaraopeta',
      areaMandal: 'Kakinada Urban',
      district: 'Kakinada',
      state: 'Andhra Pradesh',
      pinCode: '533004',
      mobile: '98481 20411',
      email: 'srinivasa.rao21@rgil.edu.in',
      interInstitution: 'Sri Chaitanya Jr. College',
      interBoardYear: 'BIEAP · 2021',
      interGroup: 'CEC (Civics, Econ., Comm.)',
      interMarks: '942 / 1000',
      interPercentage: '94.2%',
      sscSchool: 'Bhashyam High School',
      sscBoardYear: 'BSEAP · 2019',
      sscMedium: 'English',
      sscHallTicket: '1904118290',
      sscGpa: 'GPA 9.8',
      lastSynced: 'Last synced from AKNU on 18 Mar 2025 · Verified',
      flaggedIssue: '',
    },
    '23082008': {
      fullName: 'Padmavathi Devi',
      course: 'LL.B. (3-Year)',
      batch: '2023–26',
      status: 'Final',
      cgpa: 9.28,
      percentage: 88.16,
      studentClass: 'Distinction',
      mobile: '94402 88310',
      arrearsCount: 0,
      gender: 'Female',
      flaggedIssue: '',
    },
    '22082041': {
      fullName: 'Karthikeya Varma',
      course: 'B.A. LL.B. (5-Year)',
      batch: '2022–27',
      status: 'Provisional',
      cgpa: 9.15,
      percentage: 86.92,
      studentClass: 'Distinction',
      mobile: '99890 11245',
      arrearsCount: 0,
      gender: 'Male',
      flaggedIssue: '',
    },
    '23082019': {
      fullName: 'Naga Lakshmi',
      course: 'LL.B. (3-Year)',
      batch: '2023–26',
      status: 'Arrears',
      cgpa: 8.04,
      percentage: 76.38,
      studentClass: 'First Class',
      mobile: '91774 55902',
      arrearsCount: 2,
      gender: 'Female',
      dob: '08 Dec 2001',
      dobMonth: 12,
      dobDay: 8,
      flaggedIssue: '',
    },
    '24082007': {
      fullName: 'Harika Chowdary',
      course: 'LL.B. (3-Year)',
      batch: '2024–27',
      status: 'Provisional',
      cgpa: 7.92,
      percentage: 75.24,
      studentClass: 'First Class',
      mobile: '97012 44018',
      arrearsCount: 0,
      gender: 'Female',
      dob: '14 Dec 2003',
      dobMonth: 12,
      dobDay: 14,
      flaggedIssue: '',
    },
    '22082034': {
      fullName: 'Venkata Sai Kiran',
      course: 'B.A. LL.B. (5-Year)',
      batch: '2022–27',
      status: 'Provisional',
      cgpa: 8.12,
      percentage: 77.14,
      studentClass: 'First Class',
      dob: '11 Dec 2004',
      dobMonth: 12,
      dobDay: 11,
      flaggedIssue: '',
    },
    '24082012': {
      fullName: 'M. Satyanarayana',
      course: 'LL.B. (3-Year)',
      batch: '2024–27',
      mobile: '98480 31209',
      district: 'Kakinada',
      aadhaarMasked: '',
      flaggedIssue: 'Missing Aadhaar',
    },
    '23082044': {
      fullName: 'Rajeswari Devi',
      course: 'LL.B. (3-Year)',
      batch: '2023–26',
      mobile: '94912 77041',
      district: 'Kakinada Urban',
      aadhaarMasked: 'XXXX-XXXX-4821',
      flaggedIssue: 'District variant',
    },
    '24082031': {
      fullName: 'Pavan Kalyan',
      course: 'LL.B. (3-Year)',
      batch: '2024–27',
      mobile: '',
      district: 'East Godavari',
      aadhaarMasked: 'XXXX-XXXX-9012',
      flaggedIssue: 'Missing mobile',
    },
  };

  // Remaining 11 of the 14 flagged issues (total: 5 Missing Aadhaar, 4 District variant, 3 Missing mobile, 2 Missing DOB)
  const additionalFlagged: { idx: number; issue: StudentRecord['flaggedIssue']; districtOverride?: string }[] = [
    { idx: 45, issue: 'Missing Aadhaar' },
    { idx: 92, issue: 'Missing Aadhaar' },
    { idx: 155, issue: 'Missing Aadhaar' },
    { idx: 210, issue: 'Missing Aadhaar' },
    { idx: 128, issue: 'District variant', districtOverride: 'Kakinada Urban' },
    { idx: 244, issue: 'District variant', districtOverride: 'Kakinada Urban' },
    { idx: 301, issue: 'District variant', districtOverride: 'E.G. Dist' },
    { idx: 175, issue: 'Missing mobile' },
    { idx: 330, issue: 'Missing mobile' },
    { idx: 270, issue: 'Missing DOB' },
    { idx: 390, issue: 'Missing DOB' },
  ];

  const students: StudentRecord[] = [];
  let globalIdx = 0;
  let cleanCgpaCursor = 0;
  let decBirthdayCount = 3; // Naga Lakshmi, Harika Chowdary, Venkata Sai Kiran already Dec

  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  for (const spec of cohortSpecs) {
    for (let i = 1; i <= spec.count; i++) {
      const regNum = `${spec.regPrefix}${String(i).padStart(3, '0')}`;
      const isFemale = globalIdx % 2 === 1;
      const firstName = isFemale
        ? FIRST_NAMES_FEMALE[globalIdx % FIRST_NAMES_FEMALE.length]
        : FIRST_NAMES_MALE[globalIdx % FIRST_NAMES_MALE.length];
      const lastName = LAST_NAMES[(globalIdx * 3) % LAST_NAMES.length];
      const fullName = `${firstName} ${lastName}`;

      const hasArrears = i > spec.count - spec.arrears;
      const arrearsCount = hasArrears ? (i % 3 === 0 ? 2 : 1) : 0;
      const status: StudentRecord['status'] = hasArrears ? 'Arrears' : spec.status;

      let cgpa: number;
      if (hasArrears) {
        cgpa = Number((6.4 + ((globalIdx * 17) % 165) / 100).toFixed(2));
      } else {
        cgpa = cleanCgpas[cleanCgpaCursor % cleanCgpas.length];
        cleanCgpaCursor++;
      }

      const percentage = Number((cgpa * 9.5).toFixed(2));
      const studentClass =
        hasArrears
          ? 'Second Class'
          : cgpa >= 9.0
            ? 'Distinction'
            : cgpa >= 7.0
              ? 'First Class'
              : 'Second Class';

      const caste = castes[globalIdx % castes.length];
      const district = districts[(globalIdx * 7) % districts.length];
      const admissionCategory = admissionCats[(globalIdx * 5) % admissionCats.length];
      const scholarship = scholarships[(globalIdx * 3) % scholarships.length];
      const bloodGroup = bloodGroups[(globalIdx * 11) % bloodGroups.length];

      // Determine DOB (guarantee exactly 38 December birthdays)
      let monthNum = ((globalIdx * 5) % 11) + 1;
      let dayNum = ((globalIdx * 7) % 27) + 1;
      const featured = featuredByReg[regNum];
      if (!featured?.dobMonth && decBirthdayCount < 38 && globalIdx % 11 === 2) {
        monthNum = 12;
        dayNum = ((decBirthdayCount * 3) % 28) + 1;
        decBirthdayCount++;
      }
      const birthYear = spec.course.startsWith('B.A.') ? 2003 + (globalIdx % 3) : 2000 + (globalIdx % 4);
      const dob = `${String(dayNum).padStart(2, '0')} ${months[monthNum - 1]} ${birthYear}`;

      const mobile = `9${(8480 + (globalIdx % 1500)).toString().padStart(4, '0')} ${(10000 + (globalIdx * 137) % 89999).toString().padStart(5, '0')}`;
      const aadhaarLast4 = String(1000 + ((globalIdx * 97) % 8999));

      const baseStudent: StudentRecord = {
        id: regNum,
        regNo: regNum,
        admissionNo: `RGIL/${spec.batch.slice(0, 4)}/${String(i).padStart(3, '0')}`,
        fullName,
        course: spec.course,
        batch: spec.batch,
        status,
        cgpa,
        percentage,
        studentClass,
        semestersEntered: spec.sems,
        totalSemesters: spec.totalSems,
        arrearsCount,
        lawcetHallTicket: `${spec.batch.slice(2, 4)}04${String(100000 + globalIdx * 193).slice(0, 6)}`,
        lawcetRank: 120 + ((globalIdx * 17) % 2400),
        admissionCategory,
        scholarship,
        gender: isFemale ? 'Female' : 'Male',
        dob,
        dobMonth: monthNum,
        dobDay: dayNum,
        age: 2025 - birthYear,
        bloodGroup,
        caste,
        subCaste: caste === 'OC' ? 'Kapu' : caste === 'BC-B' ? 'Setti Balija' : caste === 'SC' ? 'Mala' : 'General',
        aadhaarMasked: `XXXX XXXX ${aadhaarLast4}`,
        apaarId: `3910 ${aadhaarLast4} ${String(1000 + ((globalIdx * 43) % 8999))}`,
        fatherName: `${FIRST_NAMES_MALE[(globalIdx + 5) % FIRST_NAMES_MALE.length]} ${lastName}`,
        motherName: `${FIRST_NAMES_FEMALE[(globalIdx + 7) % FIRST_NAMES_FEMALE.length]} ${lastName}`,
        parentMobile: `9440${(100000 + (globalIdx * 211) % 899999).toString().padStart(6, '0').slice(0, 1)} ${String(10000 + (globalIdx * 313) % 89999)}`,
        occupation: globalIdx % 3 === 0 ? 'State Government Employee' : globalIdx % 3 === 1 ? 'Agriculture' : 'Private Sector',
        doorStreet: `${10 + (globalIdx % 80)}-${1 + (globalIdx % 12)}-${1 + (globalIdx % 45)}, Main Road`,
        areaMandal: MANDALS[globalIdx % MANDALS.length],
        district,
        state: 'Andhra Pradesh',
        pinCode: `533${String(100 + (globalIdx % 800)).padStart(3, '0')}`,
        mobile,
        email: `${firstName.toLowerCase().replace(/\s+/g, '.')}.${regNum.slice(-3)}@rgil.edu.in`,
        interInstitution: globalIdx % 2 === 0 ? 'Sri Chaitanya Jr. College' : 'Narayana Jr. College',
        interBoardYear: `BIEAP · ${Number(spec.batch.slice(0, 4))}`,
        interGroup: globalIdx % 2 === 0 ? 'CEC (Civics, Econ., Comm.)' : 'MEC (Maths, Econ., Comm.)',
        interMarks: `${780 + (globalIdx % 190)} / 1000`,
        interPercentage: `${(78 + (globalIdx % 19)).toFixed(1)}%`,
        sscSchool: globalIdx % 2 === 0 ? 'Bhashyam High School' : 'Z.P. High School, Kakinada',
        sscBoardYear: `BSEAP · ${Number(spec.batch.slice(0, 4)) - 2}`,
        sscMedium: 'English',
        sscHallTicket: `1904${String(100000 + globalIdx * 131).slice(0, 6)}`,
        sscGpa: `GPA ${(8.2 + (globalIdx % 18) / 10).toFixed(1)}`,
        flaggedIssue: '',
        lastSynced: 'Last synced from AKNU on 18 Mar 2025 · Verified',
        deleted: false,
      };

      // Merge any featured override
      if (featured) {
        Object.assign(baseStudent, featured);
      } else {
        const extraFlag = additionalFlagged.find((f) => f.idx === globalIdx);
        if (extraFlag) {
          baseStudent.flaggedIssue = extraFlag.issue;
          if (extraFlag.issue === 'Missing Aadhaar') baseStudent.aadhaarMasked = '';
          if (extraFlag.issue === 'Missing mobile') baseStudent.mobile = '';
          if (extraFlag.issue === 'Missing DOB') {
            baseStudent.dob = '';
            baseStudent.dobMonth = undefined;
          }
          if (extraFlag.districtOverride) baseStudent.district = extraFlag.districtOverride;
        }
      }

      students.push(baseStudent);
      globalIdx++;
    }
  }

  // Sort featured students to the top for clean initial view matching Stitch design
  const priorityOrder = ['21082014', '23082008', '22082041', '23082019', '24082007'];
  students.sort((a, b) => {
    const ai = priorityOrder.indexOf(a.regNo);
    const bi = priorityOrder.indexOf(b.regNo);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return b.cgpa - a.cgpa;
  });

  return students;
}

export function generateBaselineResults(students: StudentRecord[]): PaperResultRecord[] {
  const results: PaperResultRecord[] = [];
  const srinivasaSem6Marks = [
    { code: 'BL601', int: 24, ext: 68, clearedThrough: 'Regular' as const },
    { code: 'BL602', int: 23, ext: 65, clearedThrough: 'Regular' as const },
    { code: 'BL603', int: 24, ext: 66, clearedThrough: 'Regular' as const },
    { code: 'BL604', int: 22, ext: 64, clearedThrough: 'Regular' as const },
    { code: 'BL605', int: 24, ext: 67, clearedThrough: 'Regular' as const },
    { code: 'BL606', int: 25, ext: 70, clearedThrough: 'Regular' as const },
  ];
  const srinivasaSem5Marks = [
    { code: 'BL501', int: 24, ext: 66, clearedThrough: 'Regular' as const },
    { code: 'BL502', int: 23, ext: 62, clearedThrough: 'Revaluation' as const },
    { code: 'BL503', int: 23, ext: 66, clearedThrough: 'Regular' as const },
    { code: 'BL504', int: 24, ext: 67, clearedThrough: 'Regular' as const },
    { code: 'BL505', int: 23, ext: 65, clearedThrough: 'Regular' as const },
    { code: 'BL506', int: 24, ext: 69, clearedThrough: 'Regular' as const },
  ];

  const sessionsBySem: Record<number, string> = {
    1: 'Nov 2021',
    2: 'May 2022',
    3: 'Nov 2022',
    4: 'May 2023',
    5: 'Nov 2023',
    6: 'May 2024',
  };

  // Build exactly 5,582 paper records across the 482 students with exact pass/fail & mode proportions:
  // Passed: 4,812 (3,907 Regular, 727 Supplementary, 178 Revaluation), Failed/AB: 770
  let totalTarget = 5582;
  let passedCount = 0;
  let regularCount = 0;
  let suppCount = 0;
  let revalCount = 0;
  let failCount = 0;

  // First emit featured top rows matching Results screen and Srinivasa Rao's 36 papers
  for (let sIdx = 0; sIdx < students.length; sIdx++) {
    const st = students[sIdx];
    const maxSem = st.semestersEntered || 2;
    const papersForStudent = st.regNo === '21082014' ? 36 : Math.min(36, maxSem * 6);

    for (let pIdx = 0; pIdx < papersForStudent; pIdx++) {
      if (results.length >= totalTarget) break;
      const subj = LAW_SUBJECTS[pIdx % LAW_SUBJECTS.length];
      const sem = subj.sem;
      const id = `${st.regNo}-${subj.code}`;

      if (st.regNo === '21082014') {
        const s6 = srinivasaSem6Marks.find((m) => m.code === subj.code);
        const s5 = srinivasaSem5Marks.find((m) => m.code === subj.code);
        const intMarks = s6 ? s6.int : s5 ? s5.int : 23;
        const extMarks = s6 ? s6.ext : s5 ? s5.ext : 65 + (pIdx % 4);
        const total = intMarks + extMarks;
        const clearedThrough = s6 ? s6.clearedThrough : s5 ? s5.clearedThrough : 'Regular';
        if (clearedThrough === 'Revaluation') revalCount++;
        else regularCount++;
        passedCount++;

        results.push({
          id,
          studentId: st.id,
          regNo: st.regNo,
          studentName: st.fullName,
          course: st.course,
          semester: sem,
          session: sessionsBySem[sem] || 'Jun 2025',
          paperCode: subj.code,
          subject: subj.title,
          internalMarks: intMarks,
          externalMarks: extMarks,
          totalMarks: total,
          credits: subj.credits,
          grade: computeGrade(total, 'Pass'),
          status: 'Pass',
          clearedThrough,
          clearedDate: sem === 6 ? 'Jun 2025' : sessionsBySem[sem],
          attempts: 1,
        });
        continue;
      }

      if (st.regNo === '23082019' && subj.code === 'BL301') {
        failCount++;
        results.push({
          id,
          studentId: st.id,
          regNo: st.regNo,
          studentName: st.fullName,
          course: st.course,
          semester: 3,
          session: 'Nov 2024',
          paperCode: 'BL301',
          subject: 'Constitutional Law – II',
          internalMarks: 12,
          externalMarks: 22,
          totalMarks: 34,
          credits: 5,
          grade: 'F',
          status: 'Fail',
          clearedThrough: 'Not cleared',
          clearedDate: 'Not cleared',
          attempts: 2,
        });
        continue;
      }

      if (st.regNo === '22082041' && subj.code === 'BL402') {
        suppCount++;
        passedCount++;
        results.push({
          id,
          studentId: st.id,
          regNo: st.regNo,
          studentName: st.fullName,
          course: st.course,
          semester: 4,
          session: 'Dec 2025',
          paperCode: 'BL402',
          subject: 'Law of Evidence',
          internalMarks: 20,
          externalMarks: 51,
          totalMarks: 71,
          credits: 5,
          grade: 'A',
          status: 'Pass',
          clearedThrough: 'Supplementary',
          clearedDate: 'Dec 2025',
          attempts: 2,
        });
        continue;
      }

      if (st.regNo === '23082008' && subj.code === 'BL401') {
        revalCount++;
        passedCount++;
        results.push({
          id,
          studentId: st.id,
          regNo: st.regNo,
          studentName: st.fullName,
          course: st.course,
          semester: 4,
          session: 'Aug 2025',
          paperCode: 'BL401',
          subject: 'Jurisprudence & Legal Theory',
          internalMarks: 22,
          externalMarks: 60,
          totalMarks: 82,
          credits: 5,
          grade: 'A+',
          status: 'Pass',
          clearedThrough: 'Revaluation',
          clearedDate: 'Aug 2025',
          attempts: 1,
        });
        continue;
      }

      // Deterministic allocation for remaining records to hit exact 4812 passed / 770 failed
      const remaining = totalTarget - results.length;
      const failsNeeded = 770 - failCount;
      const shouldFail =
        failsNeeded > 0 &&
        ((st.arrearsCount > 0 && pIdx === 0) ||
          remaining <= failsNeeded ||
          ((sIdx * 7 + pIdx * 13) % 8 === 0 && failsNeeded > 20));

      if (shouldFail) {
        const isAbsent = failCount % 9 === 0;
        const intMarks = isAbsent ? 15 : 11 + ((sIdx + pIdx) % 6);
        const extMarks = isAbsent ? 0 : 16 + ((sIdx * 3 + pIdx) % 11);
        const total = intMarks + extMarks;
        failCount++;
        results.push({
          id,
          studentId: st.id,
          regNo: st.regNo,
          studentName: st.fullName,
          course: st.course,
          semester: sem,
          session: sessionsBySem[sem] || 'Jun 2025',
          paperCode: subj.code,
          subject: subj.title,
          internalMarks: intMarks,
          externalMarks: extMarks,
          totalMarks: total,
          credits: subj.credits,
          grade: isAbsent ? 'AB' : 'F',
          status: isAbsent ? 'AB' : 'Fail',
          clearedThrough: 'Not cleared',
          clearedDate: 'Not cleared',
          attempts: 1 + (failCount % 2),
        });
      } else {
        let clearedThrough: PaperResultRecord['clearedThrough'] = 'Regular';
        if (revalCount < 178 && (sIdx + pIdx) % 27 === 5) {
          clearedThrough = 'Revaluation';
          revalCount++;
        } else if (suppCount < 727 && (sIdx + pIdx) % 7 === 3) {
          clearedThrough = 'Supplementary';
          suppCount++;
        } else {
          regularCount++;
        }
        passedCount++;
        const intMarks = 18 + ((sIdx + pIdx) % 8);
        const extMarks = 42 + ((sIdx * 5 + pIdx * 3) % 34);
        const total = Math.min(98, intMarks + extMarks);

        results.push({
          id,
          studentId: st.id,
          regNo: st.regNo,
          studentName: st.fullName,
          course: st.course,
          semester: sem,
          session: sessionsBySem[sem] || 'Jun 2025',
          paperCode: subj.code,
          subject: subj.title,
          internalMarks: intMarks,
          externalMarks: extMarks,
          totalMarks: total,
          credits: subj.credits,
          grade: computeGrade(total, 'Pass'),
          status: 'Pass',
          clearedThrough,
          clearedDate:
            clearedThrough === 'Supplementary'
              ? 'Dec 2025'
              : clearedThrough === 'Revaluation'
                ? 'Aug 2025'
                : 'Jun 2025',
          attempts: clearedThrough === 'Supplementary' ? 2 : 1,
        });
      }
    }
  }

  // Top up to exact 5,582 if needed
  let extraCursor = 0;
  while (results.length < totalTarget) {
    const st = students[extraCursor % students.length];
    const sem = ((extraCursor % 6) + 1);
    const subj = LAW_SUBJECTS[(extraCursor * 5) % LAW_SUBJECTS.length];
    const id = `${st.regNo}-EX${extraCursor}`;
    const shouldFail = failCount < 770;
    if (shouldFail) {
      failCount++;
      results.push({
        id,
        studentId: st.id,
        regNo: st.regNo,
        studentName: st.fullName,
        course: st.course,
        semester: sem,
        session: sessionsBySem[sem] || 'Jun 2025',
        paperCode: subj.code,
        subject: subj.title,
        internalMarks: 12,
        externalMarks: 21,
        totalMarks: 33,
        credits: subj.credits,
        grade: 'F',
        status: 'Fail',
        clearedThrough: 'Not cleared',
        clearedDate: 'Not cleared',
        attempts: 1,
      });
    } else {
      let clearedThrough: PaperResultRecord['clearedThrough'] = 'Regular';
      if (revalCount < 178) {
        clearedThrough = 'Revaluation';
        revalCount++;
      } else if (suppCount < 727) {
        clearedThrough = 'Supplementary';
        suppCount++;
      } else {
        regularCount++;
      }
      passedCount++;
      results.push({
        id,
        studentId: st.id,
        regNo: st.regNo,
        studentName: st.fullName,
        course: st.course,
        semester: sem,
        session: sessionsBySem[sem] || 'Jun 2025',
        paperCode: subj.code,
        subject: subj.title,
        internalMarks: 21,
        externalMarks: 55,
        totalMarks: 76,
        credits: subj.credits,
        grade: 'A',
        status: 'Pass',
        clearedThrough,
        clearedDate: 'Jun 2025',
        attempts: 1,
      });
    }
    extraCursor++;
  }

  // Prioritize the 4 featured result rows from RGIL_Student_Records___Results.html at the top
  const featuredResultKeys = [
    '21082014-BL602',
    '23082019-BL301',
    '22082041-BL402',
    '23082008-BL401',
  ];
  results.sort((a, b) => {
    const ai = featuredResultKeys.indexOf(a.id);
    const bi = featuredResultKeys.indexOf(b.id);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return 0;
  });

  return results;
}

export const INITIAL_SYNC_LOGS: SyncLogRecord[] = [
  {
    id: 'sync-1',
    course: 'LL.B. (3-Year)',
    batch: '2023–26',
    studentsSynced: 118,
    note: '118 students synced · 0 errors',
    status: 'Up to date',
    syncedAt: '18 Mar 2025',
  },
  {
    id: 'sync-2',
    course: 'B.A. LL.B. (5-Year)',
    batch: '2022–27',
    studentsSynced: 78,
    note: '78 students synced · 2 awaiting grades',
    status: 'Partial',
    syncedAt: '17 Mar 2025',
  },
];

export const COHORT_BASE_STATS = [
  { course: 'LL.B. (3-Year)', batch: '2023–26', enrolled: 118, passedAll: 102, withArrears: 16, passRate: 86.4, avgCgpa: 7.82, status: 'Final' as const },
  { course: 'LL.B. (3-Year)', batch: '2024–27', enrolled: 124, passedAll: 101, withArrears: 23, passRate: 81.5, avgCgpa: 7.45, status: 'Provisional' as const },
  { course: 'B.A. LL.B. (5-Year)', batch: '2021–26', enrolled: 86, passedAll: 78, withArrears: 8, passRate: 90.7, avgCgpa: 8.14, status: 'Final' as const },
  { course: 'B.A. LL.B. (5-Year)', batch: '2022–27', enrolled: 78, passedAll: 64, withArrears: 14, passRate: 82.1, avgCgpa: 7.61, status: 'Provisional' as const },
  { course: 'B.A. LL.B. (5-Year)', batch: '2023–28', enrolled: 76, passedAll: 69, withArrears: 7, passRate: 90.8, avgCgpa: 7.94, status: 'Final' as const },
];
