export type NavPage =
  | 'dashboard'
  | 'analytics'
  | 'students'
  | 'student-details'
  | 'results'
  | 'exams'
  | 'exam-fees'
  | 'automation'
  | 'local-ai'
  | 'corrections'
  | 'upload'
  | 'aknu'
  | 'export'
  | 'users';

export type StudentStatus = 'Final' | 'Provisional' | 'Arrears' | 'Discontinued';
export type ResultStatus = 'Pass' | 'Fail' | 'AB';
export type IssueType =
  | 'Missing Aadhaar'
  | 'District variant'
  | 'Missing mobile'
  | 'Missing DOB'
  | '';

export type UserRole = 'super_admin' | 'admin';

export interface UserPermissions {
  canView: boolean;
  canAdd: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canBulkUpload: boolean;
  canAknuSync: boolean;
  canExport: boolean;
}

export interface AuthUser {
  id: string;
  username: string;
  fullName: string;
  role: UserRole;
  isActive: boolean;
  mustChangePassword: boolean;
  permissions: UserPermissions;
  failedAttempts?: number;
  lockedUntil?: number | null;
  lastLoginAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  activeSessions?: number;
}

export interface AuditLogRecord {
  id: number;
  actorUsername: string;
  actorRole: string;
  action: string;
  target: string | null;
  details: string | null;
  ipAddress: string | null;
  createdAt: string;
}

export interface StudentRecord {
  id: string;
  regNo: string;
  admissionNo: string;
  fullName: string;
  course: string;
  batch: string;
  status: StudentStatus;
  cgpa: number;
  percentage: number;
  studentClass: string;
  semestersEntered: number;
  totalSemesters: number;
  arrearsCount: number;
  discontinuedReason?: string;
  discontinuedSemester?: number;
  breakOfStudyAvailed?: boolean;
  statusManuallyEdited?: boolean;
  originalBatch?: string;
  readmissionOrderId?: string;
  readmissionOrderNo?: string;
  readmissionDate?: string;
  readmittedAcademicYear?: string;
  readmittedSemester?: number;
  breakOfStudyYears?: string;
  readmissionRemarks?: string;
  transferStatus?: 'Readmitted' | 'Transferred In' | 'Transferred Out' | '';
  transferCollege?: string;
  lawcetHallTicket: string;
  lawcetRank: number;
  admissionCategory: string;
  specialCategory?: string;
  scholarship: string;
  allotmentOrderUrl?: string;
  passportPhotoUrl?: string;
  formEmail?: string;
  gender: string;
  dob: string; // e.g., "14 Aug 2003" or "DD/MM/YYYY"
  dobMonth?: number; // 1-12
  dobDay?: number;
  age: number;
  bloodGroup: string;
  caste: string;
  subCaste: string;
  aadhaarMasked: string;
  aadhaarName?: string;
  identificationMarks?: string;
  apaarId: string;
  fatherName: string;
  motherName: string;
  parentMobile: string;
  alternateMobile?: string;
  occupation: string;
  doorNo?: string;
  street?: string;
  areaLocation?: string;
  villageTown?: string;
  mandal?: string;
  doorStreet: string;
  areaMandal: string;
  district: string;
  state: string;
  pinCode: string;
  mobile: string;
  email: string;
  degreeCourseName?: string;
  degreeBranch?: string;
  degreeHallTicket?: string;
  degreeCgpaPercentage?: string;
  degreePassedYearMonth?: string;
  degreeCollegeName?: string;
  degreeUniversity?: string;
  interBoardName?: string;
  interOtherBoardName?: string;
  interHallTicket?: string;
  interPassedYearMonth?: string;
  interInstitution: string;
  interBoardYear: string;
  interGroup: string;
  interMarks: string;
  interPercentage: string;
  sscBoardName?: string;
  sscOtherBoardName?: string;
  sscPassedYearMonth?: string;
  sscSchool: string;
  sscBoardYear: string;
  sscMedium: string;
  sscHallTicket: string;
  sscGpa: string;
  flaggedIssue: IssueType;
  lastSynced: string;
  deleted?: boolean;
  ownerId?: string;
}

export interface PaperResultRecord {
  id: string;
  studentId: string;
  regNo: string;
  studentName: string;
  course: string;
  semester: number;
  session: string;
  paperCode: string;
  subject: string;
  internalMarks: number;
  externalMarks: number;
  totalMarks: number;
  credits: number;
  grade: string;
  status: ResultStatus;
  clearedThrough: 'Regular' | 'Supplementary' | 'Revaluation' | 'Not cleared';
  clearedDate: string;
  attempts: number;
  history?: string;
  gradePoint?: number;
  ownerId?: string;
}

export interface SyncLogRecord {
  id: string;
  course: string;
  batch: string;
  studentsSynced: number;
  note: string;
  status: 'Up to date' | 'Partial';
  syncedAt: string;
}

export interface CohortSummary {
  course: string;
  batch: string;
  enrolled: number;
  passedAll: number;
  withArrears: number;
  discontinued?: number;
  passRate: number;
  avgCgpa: number;
  status: 'Final' | 'Provisional';
}

export interface SavedReadmissionOrderEntry {
  sNo: string;
  regNo: string;
  studentName: string;
  course: string;
  prevCourseRaw?: string;
  prevAcademicYear?: string;
  prevSemester?: number | null;
  originalBatch: string;
  continuingBatch: string;
  targetAcademicYear: string;
  targetSemester: number | null;
  breakOfStudyYears: string;
  direction: 'readmission_rgil' | 'transfer_in_rgil' | 'transfer_out_rgil' | 'other_college';
  targetStatus: StudentStatus;
  prevCollege: string;
  targetCollege: string;
  remarks: string;
  applied: boolean;
}

export interface SavedReadmissionOrder {
  id: string;
  orderNo: string;
  orderDate: string;
  academicYear: string;
  subject: string;
  parserUsed: string;
  sourceFileName: string;
  sourceMimeType: string;
  sourceFileSize: number;
  sourceFileSha256?: string;
  orderVerified?: boolean;
  hasFileCopy: boolean;
  entries: SavedReadmissionOrderEntry[];
  appliedRegNos: string[];
  updatedCount: number;
  addedCount: number;
  appliedByUsername: string;
  createdAt: string;
}

export interface ReadmissionHistoryRecord {
  id: string;
  studentId: string;
  regNo: string;
  studentName: string;
  orderId: string;
  orderNo: string;
  orderDate: string;
  prevCourse: string;
  prevAcademicYear: string;
  prevSemester: number | null;
  prevCollege: string;
  breakOfStudyYears: string;
  targetCourse: string;
  targetAcademicYear: string;
  targetSemester: number | null;
  targetCollege: string;
  originalBatch: string;
  continuingBatch: string;
  direction: 'readmission_rgil' | 'transfer_in_rgil' | 'transfer_out_rgil' | 'other_college';
  transferStatus: string;
  targetStatus: StudentStatus;
  remarks: string;
  appliedByUsername: string;
  createdAt: string;
}

export type ReadmissionCorrectionFieldType =
  | 'regno'
  | 'name'
  | 'course'
  | 'college'
  | 'semester'
  | 'break_years';

export interface ReadmissionCorrectionRecord {
  id: string;
  fieldType: ReadmissionCorrectionFieldType;
  rawKey: string;
  rawValue: string;
  correctedValue: string;
  contextHint: string;
  hitCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReadmissionCorrectionInput {
  fieldType: ReadmissionCorrectionFieldType;
  rawValue: string;
  correctedValue: string;
  contextHint?: string;
}

export interface BulkPhotoMatchedItem {
  fileName: string;
  studentId: string;
  regNo: string;
  fullName: string;
  matchedBy: 'regNo' | 'lawcetHallTicket';
  photoUrl: string;
  fileSize: number;
}

export interface BulkPhotoUnmatchedItem {
  fileName: string;
  stem: string;
  reason: string;
}

export interface BulkPhotoInvalidItem {
  fileName: string;
  reason: string;
}

export interface BulkPhotoUploadResult {
  matched: BulkPhotoMatchedItem[];
  unmatched: BulkPhotoUnmatchedItem[];
  invalid: BulkPhotoInvalidItem[];
}

export interface ExamPaperSlot {
  sNo: string;
  examDate: string; // ISO YYYY-MM-DD
  day: string;
  paperCode: string;
  subject: string;
  maxMarks: number;
}

export type ExamScheduleStatus = 'Scheduled' | 'Completed' | 'Results Declared';

export interface ExamRevisionEntry {
  revisionNumber: number;
  replacedAt: string;
  replacedBy: string;
  previousFirstExamDate: string;
  previousLastExamDate: string;
  previousSourceFileName: string;
  note: string;
}

export interface ExamScheduleRecord {
  id: string;
  title: string;
  course: string;
  batch: string;
  semester: number;
  academicYear: string;
  examSession: string;
  examTime: string;
  regulationWef: string;
  timetableDate: string;
  firstExamDate: string;
  lastExamDate: string;
  resultDeclarationDate: string;
  daysToResult: number | null;
  status: ExamScheduleStatus;
  papers: ExamPaperSlot[];
  sourceFileName: string;
  sourceMimeType: string;
  sourceFileSize: number;
  hasFileCopy: boolean;
  notes: string;
  revisionNumber: number;
  revisionHistory: ExamRevisionEntry[];
  resultDateSource: 'manual' | 'auto-detected' | '';
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ParsedTimetableCandidate {
  pageNumber: number;
  title: string;
  course: string;
  batch: string;
  semester: number | null;
  yearOfStudy: number | null;
  academicYear: string;
  examSession: string;
  examTime: string;
  regulationWef: string;
  timetableDate: string;
  firstExamDate: string;
  lastExamDate: string;
  papers: ExamPaperSlot[];
  matchedStudentCount: number;
  availableCourseBatches: string[];
  existingExamId?: string;
  existingRevisionNumber?: number;
  existingLastExamDate?: string;
  needsReview: boolean;
  warnings: string[];
}

export interface ParsedTimetableResponse {
  sourceFileName: string;
  parserUsed: string;
  pageCount: number;
  candidates: ParsedTimetableCandidate[];
}

export type ExamFeeHead = 'Exam Fee' | 'UG Exam Fee' | 'UG Supply Fee';
export type ExamFeeType = 'Regular' | 'Supplementary';

export interface ExamFeeRecord {
  id: string;
  receiptId: string;
  receiptNo: string;
  receiptDate: string; // YYYY-MM-DD
  academicYear: string; // e.g. 2026-27
  feeHead: ExamFeeHead;
  feeType: ExamFeeType;
  amount: number;
  paymentMode: string;
  paymentRef: string;
  counter: string;
  rollNo: string;
  studentName: string;
  fatherName: string;
  course: string;
  batch: string;
  feeStudentId: string;
  matchedStudentId: string;
  matched: boolean;
  source: string;
  syncedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface ExamFeesSummaryBucket {
  key: string;
  count: number;
  amount: number;
  regularAmount?: number;
  supplementaryAmount?: number;
  studentsCount?: number;
}

export interface ExamFeesSummaryResponse {
  totalAmount: number;
  totalCount: number;
  regularAmount: number;
  regularCount: number;
  supplementaryAmount: number;
  supplementaryCount: number;
  uniqueStudentsCount: number;
  unmatchedCount: number;
  lastSynced: string | null;
  byFeeType: ExamFeesSummaryBucket[];
  byAcademicYear: ExamFeesSummaryBucket[];
  byCourse: ExamFeesSummaryBucket[];
  byBatch: ExamFeesSummaryBucket[];
}

