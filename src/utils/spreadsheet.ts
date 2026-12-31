import * as XLSX from 'xlsx';
import {
  buildAknuRegisterNo,
  compareAlphabeticalStudentName,
  courseKeyOf,
  decodeRegNo,
  normKey,
  parseBatchSpan,
  STUDENT_FORM_HEADERS,
  STUDENT_FORM_ORDER,
  STUDENT_HEADER_RULES,
} from '../data/aknuCatalog';
import type {
  ExamFeeRecord,
  FeeCounterCorrectionItem,
  NotificationDdReport,
  PaperResultRecord,
  RegNoMappingPreviewRow,
  RevaluationApplicationRecord,
  StudentRecord,
} from '../types/academic';
import { isMaskedAadhaarFormatClient, maskAadhaarValue } from './aadhaar';

function formatCellText(v: unknown): string {
  if (v instanceof Date) {
    const d = new Date(v.getTime() + 12 * 3600 * 1000);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
  }
  const s = v === undefined || v === null ? '' : String(v).trim();
  if (!s) return '';
  if (/^[-–—]+$/.test(s) || /^(n\/?a|nil|null)$/i.test(s)) return '';
  return s;
}

export function downloadStudentsTemplate(): void {
  const sampleRowsRaw: Record<string, string>[] = [
    {
      regNo: '249029700001',
      admissionNo: 'RGIL/2024/LLB/001',
      course: 'LL.B. (3-Year)',
      batch: '2024–27',
      lawcetHallTicket: '2410104521',
      lawcetRank: '1245',
      fullName: 'LAKSHMI NARAYANA',
      gender: 'Female',
      dob: '15/06/2002',
      aadhaarMasked: 'XXXX XXXX 1234',
      aadhaarName: 'LAKSHMI NARAYANA',
      identificationMarks: '1. A mole on the right cheek 2. A mole on the left forearm',
      apaarId: '123456789012',
      bloodGroup: 'O+',
      caste: 'OC',
      subCaste: 'Kapu',
      scholarship: 'Yes',
      admissionCategory: 'Convener',
      specialCategory: 'None',
      fatherName: 'VENKATA RAO',
      motherName: 'SITA DEVI',
      parentMobile: '98480 54321',
      occupation: 'Agriculture',
      degreeCourseName: 'B.Com',
      degreeBranch: 'Computer Applications',
      degreeHallTicket: '210456789',
      degreeCgpaPercentage: '8.2 CGPA',
      degreePassedYearMonth: 'May 2024',
      degreeCollegeName: 'PR Government College, Kakinada',
      degreeUniversity: 'Adikavi Nannaya University',
      interBoardName: 'BIEAP (Board of Intermediate Education, AP)',
      interOtherBoardName: '',
      interHallTicket: '1904215678',
      interMarks: '885 / 1000',
      interPassedYearMonth: 'Apr 2021',
      interInstitution: 'Narayana Junior College, Kakinada',
      sscBoardName: 'BSEAP (Board of Secondary Education, AP)',
      sscOtherBoardName: '',
      sscHallTicket: '1901234567',
      sscGpa: '9.5 GPA',
      sscPassedYearMonth: 'Mar 2019',
      sscSchool: 'ZPH School, Kakinada',
      mobile: '98480 12345',
      alternateMobile: '98480 54321',
      email: 'lakshmi.narayana@example.com',
      doorNo: '12-4-56',
      street: 'Main Road',
      areaLocation: 'Sarpavaram',
      villageTown: 'Kakinada',
      mandal: 'Kakinada Rural',
      district: 'Kakinada',
      state: 'Andhra Pradesh',
      pinCode: '533005',
    },
    {
      regNo: '249029600001',
      admissionNo: 'RGIL/2024/BALLB/001',
      course: 'B.A. LL.B. (5-Year)',
      batch: '2024–29',
      lawcetHallTicket: '2420107845',
      lawcetRank: '890',
      fullName: 'SAI KIRAN KUMAR',
      gender: 'Male',
      dob: '22/08/2006',
      aadhaarMasked: 'XXXX XXXX 5678',
      aadhaarName: 'SAI KIRAN KUMAR',
      identificationMarks: '1. A scar on the forehead 2. A mole on the right shoulder',
      apaarId: '987654321098',
      bloodGroup: 'B+',
      caste: 'BC-B',
      subCaste: 'Goud',
      scholarship: 'No',
      admissionCategory: 'Management',
      specialCategory: 'EWS (Economically Weaker Section)',
      fatherName: 'SURESH BABU',
      motherName: 'PADMAVATHI',
      parentMobile: '98481 22334',
      occupation: 'Business',
      degreeCourseName: '',
      degreeBranch: '',
      degreeHallTicket: '',
      degreeCgpaPercentage: '',
      degreePassedYearMonth: '',
      degreeCollegeName: '',
      degreeUniversity: '',
      interBoardName: 'BIEAP (Board of Intermediate Education, AP)',
      interOtherBoardName: '',
      interHallTicket: '2204891234',
      interMarks: '912 / 1000',
      interPassedYearMonth: 'Apr 2024',
      interInstitution: 'Aditya Junior College, Kakinada',
      sscBoardName: 'BSEAP (Board of Secondary Education, AP)',
      sscOtherBoardName: '',
      sscHallTicket: '2201987654',
      sscGpa: '9.8 GPA',
      sscPassedYearMonth: 'Mar 2022',
      sscSchool: 'Bhashyam High School, Kakinada',
      mobile: '98481 11223',
      alternateMobile: '98481 22334',
      email: 'saikiran.kumar@example.com',
      doorNo: '4-1-22',
      street: 'Temple Street',
      areaLocation: 'Bhanugudi',
      villageTown: 'Kakinada',
      mandal: 'Kakinada Urban',
      district: 'Kakinada',
      state: 'Andhra Pradesh',
      pinCode: '533003',
    },
  ];

  const headers = STUDENT_FORM_ORDER.map((f) => STUDENT_FORM_HEADERS[f]);
  const rows = sampleRowsRaw.map((sample) => {
    const row: Record<string, string> = {};
    for (const field of STUDENT_FORM_ORDER) {
      const header = STUDENT_FORM_HEADERS[field];
      row[header] = sample[field] || '';
    }
    return row;
  });

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows, { header: headers });
  ws['!cols'] = headers.map((h) => ({ wch: Math.min(42, Math.max(16, h.length + 3)) }));
  XLSX.utils.book_append_sheet(wb, ws, 'Students');

  const guideRows = [
    {
      Field: 'Register Number & FULL NAME AS PER SSC',
      'Allowed / Recommended Values': 'Required for every student row (or LAWCET Hall Ticket if Register Number is not yet allotted)',
      Notes: 'Delete the two sample rows before uploading your real student roster.',
    },
    {
      Field: 'COURSE',
      'Allowed / Recommended Values': 'LL.B. (3-Year)  |  B.A. LL.B. (5-Year)',
      Notes: 'Determines qualifying examination (Degree for 3-Year LL.B.; Intermediate for 5-Year B.A. LL.B.).',
    },
    {
      Field: 'Batch',
      'Allowed / Recommended Values': '3-Year LL.B.: 2024–27, 2025–28  |  5-Year B.A. LL.B.: 2024–29, 2025–30',
      Notes: 'Must match the 3-year or 5-year span of the selected course.',
    },
    {
      Field: 'ELIGIBLE FOR SCHOLARSHIP? (Yes/No)',
      'Allowed / Recommended Values': 'Yes  |  No',
      Notes: 'Used by scholarship eligibility tracking and reports.',
    },
    {
      Field: 'ADMISSION QUOTA',
      'Allowed / Recommended Values': 'Convener  |  Management  |  Spot  (or custom quota)',
      Notes: 'Matches the Admission Quota dropdown in the registration form.',
    },
    {
      Field: 'SPECIAL CATEGORY',
      'Allowed / Recommended Values': 'None  |  CAP (Children of Armed Personnel)  |  PH (Physically Handicapped)  |  EWS (Economically Weaker Section)  |  NCC  |  Sports  (or custom)',
      Notes: 'Leave blank or enter None if not applicable.',
    },
    {
      Field: 'Degree Columns (7 columns)',
      'Allowed / Recommended Values': 'Fill for LL.B. (3-Year) students only',
      Notes: 'Leave blank for B.A. LL.B. (5-Year) students (qualifying exam is Intermediate / 10+2).',
    },
    {
      Field: 'INTERMEDIATE/DIPLOMA BOARD NAME',
      'Allowed / Recommended Values': 'BIEAP (Board of Intermediate Education, AP) | TS BIE | SBTET AP | CBSE | ISC / CISCE | NIOS | Other',
      Notes: 'If Other, enter the board name in INTERMEDIATE/DIPLOMA OTHER BOARD NAME.',
    },
    {
      Field: '10TH/SSC BOARD NAME',
      'Allowed / Recommended Values': 'BSEAP (Board of Secondary Education, AP) | TS BSE | CBSE | ICSE / CISCE | NIOS | Other',
      Notes: 'If Other, enter the board name in 10TH/SSC OTHER BOARD NAME.',
    },
    {
      Field: 'Student Photographs',
      'Allowed / Recommended Values': 'Not required in Excel',
      Notes: 'Upload student photos in bulk under Bulk Upload -> Student Photos (Bulk by Reg.No) named as <RegisterNumber>.jpg or .png.',
    },
  ];
  const wsGuide = XLSX.utils.json_to_sheet(guideRows);
  wsGuide['!cols'] = [{ wch: 36 }, { wch: 62 }, { wch: 64 }];
  XLSX.utils.book_append_sheet(wb, wsGuide, 'Guide & Allowed Values');

  XLSX.writeFile(wb, 'rgil-students-template.xlsx');
}

export function downloadResultsTemplate(): void {
  const sampleRows = [
    {
      regNo: '249029700001',
      semester: 1,
      paperNo: 1,
      subjectName: 'Law of Contracts-I',
      internal: 22,
      external: 58,
      status: '',
      session: 'Apr 2025',
    },
  ];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(sampleRows);
  XLSX.utils.book_append_sheet(wb, ws, 'Results');
  XLSX.writeFile(wb, 'rgil-results-template.xlsx');
}

export function downloadReadmissionTemplate(): void {
  const sampleRows = [
    {
      'S.No': 1,
      'Order No': 'No.AKNU/CDC/LLB & BA LLB/Break/Transfer/2025-26/05',
      'Order Date': '19.01.2026',
      'Regd. No': '239029700046',
      'Student Name': 'Kakarla Jyothi Priya',
      'Prev Course': 'II LL.B',
      'Prev Academic Year': '2024-25',
      'Prev Semester': 'III Sem',
      'Prev College': 'Rajiv Gandhi Institute of Law, Kakinada',
      'Break of Study': '2024-25',
      'Target Course': 'II LL.B',
      'Target Academic Year': '2025-26',
      'Target Semester': 'IV Sem',
      'Target College': 'Rajiv Gandhi Institute of Law, Kakinada',
      Remarks: 'Eligible for IV Semester and Need to write backlog exams if any',
    },
  ];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(sampleRows);
  XLSX.utils.book_append_sheet(wb, ws, 'Readmissions');
  XLSX.writeFile(wb, 'aknu-readmission-order-template.xlsx');
}

export function downloadFirstYearTemplate(): void {
  const sampleRows = [
    {
      admission_no: 'RGIL/2026/LLB/001',
      name: 'ANANYA SRI DEVI',
      father_name: 'RAMESH BABU',
      dob: '14/08/2004',
      gender: 'Female',
      aadhaar: '234567890124',
      course: 'LL.B. (3-Year)',
      batch: '2026–29',
      mobile: '9848011223',
      email: 'ananya@example.com',
      caste: 'OC',
      admissionCategory: 'Convener',
    },
    {
      admission_no: 'RGIL/2026/BALLB/001',
      name: 'KIRAN KUMAR REDDY',
      father_name: 'SUBBA RAO',
      dob: '21/03/2008',
      gender: 'Male',
      aadhaar: '345678901238',
      course: 'B.A. LL.B. (5-Year)',
      batch: '2026–31',
      mobile: '9848044556',
      email: 'kiran@example.com',
      caste: 'BC-B',
      admissionCategory: 'Management',
    },
  ];
  const headers = [
    'admission_no',
    'name',
    'father_name',
    'dob',
    'gender',
    'aadhaar',
    'course',
    'batch',
    'mobile',
    'email',
    'caste',
    'admissionCategory',
  ];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(sampleRows, { header: headers });
  ws['!cols'] = headers.map((h) => ({ wch: Math.max(16, h.length + 6) }));
  XLSX.utils.book_append_sheet(wb, ws, 'FirstYearStudents');

  const guide = [
    {
      Column: 'admission_no',
      Requirement: 'Required (unique)',
      Notes: 'College admission number used until AKNU issues Register Numbers.',
    },
    {
      Column: 'name, father_name',
      Requirement: 'Required',
      Notes: 'Student name and father name as per SSC / admission form.',
    },
    {
      Column: 'dob, gender',
      Requirement: 'Recommended (DD/MM/YYYY)',
      Notes: 'Used for duplicate detection and admission records.',
    },
    {
      Column: 'aadhaar',
      Requirement: '12-digit Aadhaar (Verhoeff validated)',
      Notes: 'Encrypted with AES-256-GCM at rest on the server; masked everywhere in the UI and exports.',
    },
    {
      Column: 'course, batch',
      Requirement: 'Required',
      Notes: 'Course: LL.B. (3-Year) or B.A. LL.B. (5-Year). Batch: e.g. 2026–29 or 2026–31.',
    },
  ];
  const wsGuide = XLSX.utils.json_to_sheet(guide);
  wsGuide['!cols'] = [{ wch: 24 }, { wch: 36 }, { wch: 64 }];
  XLSX.utils.book_append_sheet(wb, wsGuide, 'Guide');

  XLSX.writeFile(wb, 'rgil-first-year-template.xlsx');
}

export function exportFullWorkbook(
  students: StudentRecord[],
  results: PaperResultRecord[],
): void {
  const activeStudents = students.filter((s) => !s.deleted);
  const studentsSheetData = activeStudents.map((s) => ({
    'Register Number': s.regNo,
    'Admission Number': s.admissionNo,
    COURSE: s.course,
    Batch: s.batch,
    'Original Batch': s.originalBatch || '',
    Status: s.status,
    'AP LAWCET HALL TICKET NUMBER': s.lawcetHallTicket,
    'AP LAWCET RANK': s.lawcetRank || '',
    'FULL NAME AS PER SSC (IN CAPITAL LETTERS)': s.fullName,
    GENDER: s.gender,
    'DATE OF BIRTH (DD/MM/YYYY)': s.dob,
    'AADHAAR NUMBER': maskAadhaarValue(s.aadhaarMasked),
    'NAME AS PER AADHAAR CARD': s.aadhaarName || '',
    'IDENTIFICATION MARKS (Moles as per SSC)': s.identificationMarks || '',
    'APAAR ID': s.apaarId,
    'BLOOD GROUP': s.bloodGroup,
    CASTE: s.caste,
    'SUB-CASTE': s.subCaste,
    'ELIGIBLE FOR SCHOLARSHIP? (Yes/No)': s.scholarship,
    'ADMISSION QUOTA': s.admissionCategory || '',
    'SPECIAL CATEGORY': s.specialCategory || 'None',
    'FATHER’S NAME AS PER APPLICANT’S SSC/10TH BOARD': s.fatherName,
    'MOTHER’S NAME AS PER APPLICANT’S SSC/10TH BOARD': s.motherName,
    'PARENT MOBILE NUMBER': s.parentMobile || '',
    'PARENT OCCUPATION': s.occupation || '',
    'NAME OF THE DEGREE COURSE': s.degreeCourseName || '',
    'DEGREE BRANCH/ SPECIALIZATION': s.degreeBranch || '',
    'DEGREE HALL TICKET NUMBER': s.degreeHallTicket || '',
    'DEGREE CGPA / PERCENTAGE': s.degreeCgpaPercentage || '',
    'DEGREE PASSED OUT YEAR & MONTH': s.degreePassedYearMonth || '',
    'DEGREE COLLEGE NAME': s.degreeCollegeName || '',
    'NAME OF THE UNIVERSITY': s.degreeUniversity || '',
    'INTERMEDIATE/DIPLOMA BOARD NAME': s.interBoardName || '',
    'INTERMEDIATE/DIPLOMA OTHER BOARD NAME': s.interOtherBoardName || '',
    'INTERMEDIATE/DIPLOMA HALL TICKET NUMBER': s.interHallTicket || '',
    'INTERMEDIATE/DIPLOMA CGPA / MARKS': s.interMarks,
    'INTERMEDIATE/DIPLOMA PASSED OUT YEAR & MONTH': s.interPassedYearMonth || '',
    'INTERMEDIATE/DIPLOMA COLLEGE NAME': s.interInstitution,
    '10TH/SSC BOARD NAME': s.sscBoardName || '',
    '10TH/SSC OTHER BOARD NAME': s.sscOtherBoardName || '',
    '10TH/SSC HALL TICKET NUMBER': s.sscHallTicket,
    '10TH/SSC CGPA / MARKS': s.sscGpa,
    '10TH/SSC PASSED OUT YEAR & MONTH': s.sscPassedYearMonth || '',
    '10TH/SSC SCHOOL NAME': s.sscSchool,
    'MOBILE NUMBER': s.mobile,
    'ALTERNATE MOBILE NUMBER / WHATSAPP NUMBER': s.alternateMobile || s.parentMobile || '',
    'EMAIL ID': s.email || s.formEmail || '',
    'Door No': s.doorNo || '',
    Street: s.street || '',
    'Area/Location': s.areaLocation || '',
    'Village/Town': s.villageTown || '',
    Mandal: s.mandal || '',
    District: s.district,
    State: s.state,
    'PIN Code': s.pinCode,
    'Transfer / Readmission': s.transferStatus || '',
    'Readmission Order No': s.readmissionOrderNo || '',
    'Readmitted Sem / AY':
      s.readmittedSemester || s.readmittedAcademicYear
        ? `${s.readmittedSemester ? `Sem ${s.readmittedSemester}` : ''}${s.readmittedSemester && s.readmittedAcademicYear ? ' · ' : ''}${s.readmittedAcademicYear || ''}`
        : '',
  }));

  const resultsSheetData = results.map((r) => ({
    'Register Number': r.regNo,
    'Student Name': r.studentName,
    Course: r.course,
    Semester: r.semester,
    Session: r.session,
    'Paper Code': r.paperCode,
    Subject: r.subject,
    Internal: r.internalMarks,
    External: r.externalMarks,
    'Total Marks': r.totalMarks,
    Credits: r.credits,
    Grade: r.grade,
    Status: r.status,
    'Cleared Through': r.clearedThrough,
    'Cleared Date': r.clearedDate,
    Attempts: r.attempts,
    'Attempt History': r.history || `${r.grade} (${r.clearedThrough})`,
  }));

  const summarySheetData = activeStudents.map((s) => ({
    'Register Number': s.regNo,
    'Student Name': s.fullName,
    Course: s.course,
    Batch: s.batch,
    'Original Batch': s.originalBatch || '',
    'Semesters Entered': s.semestersEntered,
    'Arrears Count': s.arrearsCount,
    CGPA: s.cgpa,
    Percentage: `${s.percentage}%`,
    Class: s.studentClass,
    Status: s.status,
    'Transfer / Readmission': s.transferStatus || '',
    'Readmission Order No': s.readmissionOrderNo || '',
    'Discontinued Reason': s.discontinuedReason || '',
    'Break of Study Availed': s.breakOfStudyAvailed ? 'Yes' : 'No',
  }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(studentsSheetData), 'Students');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(resultsSheetData), 'Results');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summarySheetData), 'Summary');
  XLSX.writeFile(wb, 'results-export.xlsx');
}

export function exportFilteredStudents(students: StudentRecord[]): void {
  const rows = students.map((s) => ({
    'Register No.': s.regNo || 'Pending',
    'Admission No.': s.admissionNo || '',
    'Student Name': s.fullName,
    Course: s.course,
    Batch: s.batch,
    'Original Batch': s.originalBatch || '',
    Mobile: s.mobile,
    District: s.district,
    Caste: s.caste,
    CGPA: s.cgpa,
    Arrears: s.arrearsCount,
    Status: s.status,
    'Transfer / Readmission': s.transferStatus || '',
    'Readmission Order No': s.readmissionOrderNo || '',
    'Discontinued Reason': s.discontinuedReason || '',
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Students');
  XLSX.writeFile(wb, 'rgil-students-filtered.xlsx');
}

export function exportFilteredResults(results: PaperResultRecord[]): void {
  const rows = results.map((r) => ({
    'Register No.': r.regNo,
    Student: r.studentName,
    Semester: r.semester,
    'Paper Code': r.paperCode,
    Paper: r.subject,
    Marks: `${r.totalMarks} / 100`,
    Grade: r.grade,
    'Cleared Through': r.clearedThrough,
    'Attempt History': r.history || '',
    Status: r.status,
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Results');
  XLSX.writeFile(wb, 'rgil-results-filtered.xlsx');
}

function examFeeExportRows(items: ExamFeeRecord[], includeDeleted = false) {
  const source = includeDeleted ? items : items.filter((f) => !f.deletedAt);
  return source.map((f) => {
    const semLabel =
      f.semesters && f.semesters.length > 0
        ? f.semesters.map((s) => `Sem ${s}`).join(', ')
        : f.semester
          ? `Sem ${f.semester}`
          : '';
    const safeRoll =
      f.enteredIdentifierKind === 'aadhaar' || isMaskedAadhaarFormatClient(f.rollNo)
        ? maskAadhaarValue(f.rollNo)
        : f.rollNo;
    const base: Record<string, string | number> = {
      'Roll No': safeRoll,
      'Student Name': f.studentName,
      Course: f.course,
      Batch: f.batch,
      Semester: semLabel,
      'Academic Year': f.academicYear,
      'Fee Head': f.feeHead,
      Type: f.feeType,
      Amount: f.amount,
      'Allocated Amount': f.allocatedAmount ?? 0,
      'Unallocated Amount': f.unallocatedAmount ?? f.amount,
      Classification: f.classification || 'Unallocated',
      Timing: f.timingClassification || 'Historical',
      'Allocated To': (f.allocations || [])
        .map((a) => `${a.notificationTitle} · ${a.kind} Sem ${a.semester} · ₹${a.allocatedAmount} (${a.matchMode})`)
        .join('; '),
      'Receipt No': f.receiptNo,
      Date: f.receiptDate,
      'Payment Mode': f.paymentMode,
      Reference: f.paymentRef,
      Counter: f.counter,
      Matched: f.matched ? 'Matched' : 'Unmatched',
    };
    if (includeDeleted) {
      base.Status = f.deletedAt ? 'Deleted' : 'Active';
      base['Delete Reason'] = f.deletedAt ? f.deleteReason || '' : '';
    }
    return base;
  });
}

export function exportExamFeesExcel(
  items: ExamFeeRecord[],
  options?: { includeDeleted?: boolean },
): void {
  const rows = examFeeExportRows(items, Boolean(options?.includeDeleted));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Exam Fees');
  XLSX.writeFile(wb, 'rgil-exam-fees-filtered.xlsx');
}

function escapeCsvCell(value: unknown): string {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function exportExamFeesCsv(
  items: ExamFeeRecord[],
  options?: { includeDeleted?: boolean },
): void {
  const includeDeleted = Boolean(options?.includeDeleted);
  const rows = examFeeExportRows(items, includeDeleted);
  const headers = [
    'Roll No',
    'Student Name',
    'Course',
    'Batch',
    'Semester',
    'Academic Year',
    'Fee Head',
    'Type',
    'Amount',
    'Allocated Amount',
    'Unallocated Amount',
    'Classification',
    'Timing',
    'Allocated To',
    'Receipt No',
    'Date',
    'Payment Mode',
    'Reference',
    'Counter',
    'Matched',
    ...(includeDeleted ? ['Status', 'Delete Reason'] : []),
  ];
  const lines = [
    headers.map((h) => escapeCsvCell(h)).join(','),
    ...rows.map((row) =>
      headers.map((h) => escapeCsvCell(row[h])).join(','),
    ),
  ];
  const csvContent = `\uFEFF${lines.join('\r\n')}`;
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'rgil-exam-fees-filtered.csv';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function mapStudentSpreadsheetRows(rawRows: Record<string, unknown>[]): Record<string, string>[] {
  if (rawRows.length === 0) return [];
  const headerSet = new Set<string>();
  for (const row of rawRows) {
    for (const key of Object.keys(row)) headerSet.add(key);
  }
  const colMap: Record<string, string> = {};
  for (const h of headerSet) {
    const n = normKey(h);
    const match = STUDENT_HEADER_RULES.find(([, re]) => re.test(n));
    if (match && !Object.values(colMap).includes(match[0])) {
      colMap[h] = match[0];
    }
  }
  return rawRows.map((row) => {
    const out: Record<string, string> = {};
    for (const [origCol, val] of Object.entries(row)) {
      const mapped = colMap[origCol];
      if (mapped) {
        out[mapped] = formatCellText(val);
      } else {
        out[origCol] = formatCellText(val);
      }
    }
    return out;
  });
}

export async function parseSpreadsheetFile(file: File): Promise<Record<string, unknown>[]> {
  const buffer = await file.arrayBuffer();
  const wb = XLSX.read(buffer, { type: 'array', cellDates: true });
  const firstSheet = wb.SheetNames[0];
  if (!firstSheet) return [];
  const ws = wb.Sheets[firstSheet];
  const raw = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '' });
  return raw.map((row) => {
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      next[k] = v instanceof Date ? formatCellText(v) : v;
    }
    return next;
  });
}

function formatRvOutcomeText(app: RevaluationApplicationRecord): string {
  const details = app.selectedPapers.map((p) => {
    const before = p.grade || p.status || '—';
    const after = p.currentGrade || p.currentStatus || before;
    const tag = p.outcomeStatus ? ` [${p.outcomeStatus}]` : '';
    return `${p.paperCode}: ${before} -> ${after}${tag}`;
  });
  return `${app.rvOutcomeSummary || 'No Change'} (${details.join('; ')})`;
}

function revaluationExportRows(items: RevaluationApplicationRecord[]): Record<string, string | number>[] {
  return items.map((app) => ({
    'Roll No': app.rollNo,
    'Student Name': app.fullName,
    Course: app.course,
    Batch: app.batch,
    Semesters: app.semesters.map((s) => `Sem ${s}`).join(', '),
    'Subject Count': app.subjectCount,
    Subjects: app.selectedPapers.map((p) => `${p.paperCode} - ${p.paperName} (Sem ${p.semester})`).join('; '),
    'Fee Per Subject': app.feePerSubject,
    'Total Fee Due': app.feeDue,
    'Amount Paid': app.feePaid,
    Status: app.status,
    'RV Result Outcome': formatRvOutcomeText(app),
    'Receipt Nos': (app.receiptNos || []).join(', '),
    'Transaction Refs': (app.transactionIds || []).join(', '),
    'Acknowledgement No': app.acknowledgementNo || '',
    'Issued By': app.issuedBy || '',
    'Issued At': app.issuedAt || '',
    Notes: app.notes || '',
  }));
}

export function exportRevaluationExcel(
  items: RevaluationApplicationRecord[],
  fileName = 'rgil-revaluation-applications.xlsx',
): void {
  const rows = revaluationExportRows(items);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Revaluation');
  XLSX.writeFile(wb, fileName);
}

export function exportRevaluationCsv(
  items: RevaluationApplicationRecord[],
  fileName = 'rgil-revaluation-applications.csv',
): void {
  const rows = revaluationExportRows(items);
  const headers = [
    'Roll No',
    'Student Name',
    'Course',
    'Batch',
    'Semesters',
    'Subject Count',
    'Subjects',
    'Fee Per Subject',
    'Total Fee Due',
    'Amount Paid',
    'Status',
    'RV Result Outcome',
    'Receipt Nos',
    'Transaction Refs',
    'Acknowledgement No',
    'Issued By',
    'Issued At',
    'Notes',
  ];
  const lines = [
    headers.map((h) => escapeCsvCell(h)).join(','),
    ...rows.map((row) => headers.map((h) => escapeCsvCell(row[h])).join(',')),
  ];
  const csvContent = `\uFEFF${lines.join('\r\n')}`;
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadRegNoMappingTemplate(): void {
  const sampleRows = [
    {
      admission_no: 'RGIL/2026/LLB/001',
      aadhaar: '123412341234',
      name: 'LAKSHMI NARAYANA',
      father_name: 'VENKATA RAO',
      dob: '2004-05-15',
      register_no: '269029700001',
    },
    {
      admission_no: 'RGIL/2026/BALLB/001',
      aadhaar: '',
      name: 'ANANYA SHARMA',
      father_name: 'RAMESH SHARMA',
      dob: '2008-03-20',
      register_no: '269029600001',
    },
  ];
  const ws = XLSX.utils.json_to_sheet(sampleRows, {
    header: ['admission_no', 'aadhaar', 'name', 'father_name', 'dob', 'register_no'],
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'RegisterNoMapping');
  XLSX.writeFile(wb, 'rgil-reg-no-mapping-template.xlsx');
}

export function downloadPendingRegNoAlphabeticalWorksheet(students: StudentRecord[]): number {
  const active = students.filter((s) => !s.deleted);
  const pending = active.filter((s) => !String(s.regNo || '').trim());
  if (pending.length === 0) return 0;

  // Track highest existing serial per (admissionYear | courseKey) so new alphabetical serials continue cleanly
  const maxSerialByCohort = new Map<string, number>();
  for (const s of active) {
    const reg = String(s.regNo || '').trim();
    if (!reg) continue;
    const dec = decodeRegNo(reg);
    if (!dec.valid || !dec.course || !dec.batchYear) continue;
    const serialNum = Number(dec.serial) || 0;
    const key = `${dec.batchYear}|${dec.course}`;
    if (serialNum > (maxSerialByCohort.get(key) || 0)) {
      maxSerialByCohort.set(key, serialNum);
    }
  }

  // Group pending students by (admissionYear | courseKey) and sort each cohort strictly A-Z by student name
  const groups = new Map<string, StudentRecord[]>();
  for (const s of pending) {
    const cKey = courseKeyOf(s.course, s.regNo);
    const span = parseBatchSpan(s.batch);
    const admYear = span ? String(span.startYear) : String(new Date().getFullYear());
    const key = `${admYear}|${cKey}`;
    const list = groups.get(key) || [];
    list.push(s);
    groups.set(key, list);
  }

  const outRows: Array<Record<string, string | number>> = [];
  const sortedKeys = Array.from(groups.keys()).sort();
  for (const key of sortedKeys) {
    const [admYear, cKey] = key.split('|');
    const list = [...(groups.get(key) || [])].sort((a, b) =>
      compareAlphabeticalStudentName(a.fullName, b.fullName),
    );
    let nextSerial = (maxSerialByCohort.get(key) || 0) + 1;
    list.forEach((s, idx) => {
      const registerNo = buildAknuRegisterNo({
        admissionYear: Number(admYear),
        course: cKey === 'BALLB' ? 'BALLB' : 'LLB',
        rollNumber: nextSerial + idx,
      });
      outRows.push({
        admission_no: s.admissionNo || '',
        aadhaar: s.aadhaarMasked || '',
        name: s.fullName || '',
        father_name: s.fatherName || '',
        dob: s.dob || '',
        course: s.course || '',
        batch: s.batch || '',
        alpha_order: idx + 1,
        register_no: registerNo,
      });
    });
  }

  const ws = XLSX.utils.json_to_sheet(outRows, {
    header: [
      'admission_no',
      'aadhaar',
      'name',
      'father_name',
      'dob',
      'course',
      'batch',
      'alpha_order',
      'register_no',
    ],
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'AlphabeticalMapping');
  XLSX.writeFile(wb, 'rgil-pending-reg-no-alphabetical.xlsx');
  return outRows.length;
}

export function exportRegNoMappingFailuresExcel(
  rows: RegNoMappingPreviewRow[],
  fileName = 'rgil-reg-no-mapping-issues.xlsx',
): void {
  const out = rows
    .filter((r) => r.status !== 'matched')
    .map((r) => ({
      'Row #': r.rowNumber,
      Status: r.status.replace(/_/g, ' '),
      'Admission No': r.admissionNo || '',
      'Aadhaar (Masked)': r.aadhaarMasked || '',
      Name: r.fullName || '',
      'Father Name': r.fatherName || '',
      DOB: r.dob || '',
      'Register No (File)': r.registerNo || '',
      'Existing Reg No (DB)': r.existingRegNo || '',
      'Matched Student': r.matchedStudentName || '',
      Course: r.course || '',
      Batch: r.batch || '',
      Reason: r.reason || '',
    }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(out), 'Unmatched & Issues');
  XLSX.writeFile(wb, fileName);
}

export function exportFeeCounterCorrectionsExcel(
  items: FeeCounterCorrectionItem[],
  fileName = 'rgil-fee-counter-corrections.xlsx',
): void {
  const rows = items.map((c) => ({
    'Receipt No': c.receiptNo,
    'Receipt Date': c.receiptDate,
    Counter: c.counter,
    'Fee Head': c.feeHead,
    'Fee Type': c.feeType,
    Amount: c.amount,
    'Entry Kind': c.entryKind === 'walkin' ? 'Walk-in' : 'Regular',
    'Student Register No': c.studentRegNo || 'Pending',
    'Admission No': c.studentAdmissionNo || '',
    'Student Name (DB)': c.recordName,
    'Entered Name (Counter)': c.enteredName,
    'Name Match %': c.nameScore !== null ? Math.round(c.nameScore * 100) : '',
    'Aadhaar (DB Masked)': c.recordAadhaarMasked || '',
    'Aadhaar (Counter Masked)': c.enteredAadhaarMasked || '',
    'Aadhaar Digit Diff': c.aadhaarDistance ?? '',
    'Match Method': c.matchMethod,
    'Correction Type': c.correctionType.replace(/_/g, ' '),
    'Resolved By': c.resolvedBy,
    'Resolved At': c.resolvedAt,
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Fee Counter Corrections');
  XLSX.writeFile(wb, fileName);
}

export function exportNotificationDdReportExcel(
  report: NotificationDdReport,
  fileName?: string,
): void {
  const wb = XLSX.utils.book_new();
  const summaryRows = [
    { Metric: 'Notification Title', Value: report.notification.title },
    { Metric: 'Reference No', Value: report.notification.reference || '—' },
    { Metric: 'Session', Value: report.notification.sessionLabel || '—' },
    { Metric: 'Total Eligible Candidates', Value: report.summary.totalCandidates },
    { Metric: 'Paid / Acknowledged Candidates', Value: report.summary.paidOrAckCandidates },
    { Metric: 'Candidates Missing Register Number', Value: report.summary.missingRegNoCandidates },
    { Metric: 'Regular Candidates', Value: report.summary.regularCandidateCount },
    { Metric: 'Regular Expected Total (Rs)', Value: report.summary.regularExpectedTotal },
    { Metric: 'Regular Collected Total (Rs)', Value: report.summary.regularPaidTotal },
    { Metric: 'Supplementary Candidates', Value: report.summary.supplementaryCandidateCount },
    { Metric: 'Supplementary Expected Total (Rs)', Value: report.summary.supplementaryExpectedTotal },
    { Metric: 'Supplementary Collected Total (Rs)', Value: report.summary.supplementaryPaidTotal },
    { Metric: 'Grand Expected DD Total (Rs)', Value: report.summary.grandExpectedTotal },
    { Metric: 'Grand Collected Total (Rs)', Value: report.summary.grandPaidTotal },
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryRows), 'DD Summary');

  const breakdownRows = report.breakdownByProgrammeBatch.map((b) => ({
    Programme: b.programme,
    Batch: b.batch,
    Kind: b.kind,
    Semester: b.semesterLabel,
    Candidates: b.candidateCount,
    'Paid / Ack': b.paidCount,
    'Missing Reg No': b.missingRegNoCount,
    'Expected Fee (Rs)': b.expectedTotal,
    'Collected Fee (Rs)': b.paidTotal,
  }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(breakdownRows), 'Programme Breakdown');

  const missingRows = report.missingRegNoStudents.map((m) => ({
    'Register No': 'Pending',
    'Admission No': m.admissionNo || '—',
    'Student Name': m.fullName,
    'Father Name': m.fatherName || '',
    Course: m.course,
    Batch: m.batch,
    'Aadhaar (Masked)': m.aadhaarMasked || '',
    Appearance: m.kindSummary,
    'Fee Due (Rs)': m.feeDue,
    'Fee Paid (Rs)': m.feePaid,
    Status: m.overallStatus,
    'Acknowledgement No': m.acknowledgementNo || '',
  }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(missingRows), 'Missing Register No');

  const safeSlug = (report.notification.sessionLabel || report.notification.id || 'dd-report')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .toLowerCase();
  XLSX.writeFile(wb, fileName || `rgil-dd-report-${safeSlug}.xlsx`);
}


