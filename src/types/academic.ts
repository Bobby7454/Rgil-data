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
  beforeJson?: string | null;
  afterJson?: string | null;
  reason?: string | null;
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
  aadhaarConsentNote?: string;
  regNoPending?: boolean;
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
  resultDate?: string;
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

export type ExamFeeHead = 'Exam Fee' | 'UG Exam Fee' | 'UG Supply Fee' | 'Revaluation Fee';
export type ExamFeeType = 'Regular' | 'Supplementary' | 'Revaluation';
export type ExamFeeCaptureMode = 'live' | 'resync';
export type ExamFeeTimingClassification = 'Live' | 'Backfilled' | 'Historical' | 'Ignored';
export type ExamFeeClassification =
  | 'Live'
  | 'Backfilled'
  | 'Historical'
  | 'Allocated'
  | 'Unallocated'
  | 'Ignored';

export interface ExamFeeAllocationSummary {
  id: string;
  examFeeId: string;
  registrationId: string;
  notificationId: string;
  notificationTitle?: string;
  studentId: string;
  kind: 'Regular' | 'Supplementary' | 'Revaluation';
  semester: number;
  allocatedAmount: number;
  matchMode: 'auto' | 'manual';
  allocatedBy: string;
  notes: string;
  status: 'active' | 'unlinked';
  createdAt: string;
}

export interface CandidateAllocatedReceiptItem {
  allocationId: string;
  examFeeId: string;
  receiptNo: string;
  receiptDate: string;
  paymentRef: string;
  feeHead: ExamFeeHead;
  amount: number;
  allocatedAmount: number;
  matchMode: 'auto' | 'manual';
  needsConfirmation?: boolean;
  confirmationReason?: string;
  confirmedBy?: string;
  confirmedAt?: string;
}

export interface CrossTypeSurplusSuggestion {
  sourceFeeId: string;
  sourceReceiptNo: string;
  sourceKind: 'Regular' | 'Supplementary';
  surplusAmount: number;
  targetRegistrationId: string;
  targetKind: 'Regular' | 'Supplementary';
  targetSemester: number;
  targetDue: number;
  message: string;
}

export interface ExamFeeRecord {
  id: string;
  receiptId: string;
  receiptNo: string;
  receiptDate: string; // YYYY-MM-DD
  academicYear: string; // e.g. 2026-27
  feeHead: ExamFeeHead;
  feeType: ExamFeeType;
  feeTypeNote?: string;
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
  capture?: ExamFeeCaptureMode;
  receivedAt?: string;
  classification?: ExamFeeClassification;
  timingClassification?: ExamFeeTimingClassification;
  classificationReason?: string;
  historicalOverride?: boolean;
  cleanupBatchId?: string;
  allocatedAmount?: number;
  unallocatedAmount?: number;
  isOverpaid?: boolean;
  allocations?: ExamFeeAllocationSummary[];
  semester?: number | null;
  semesters?: number[];
  semesterSource?: 'allocation' | 'schedule' | 'inferred' | 'unknown';
  deletedAt?: string | null;
  deletedBy?: string;
  deleteReason?: string;
  restoredAt?: string;
  restoredBy?: string;
  matchStatus?: FeeMatchReviewStatus;
  enteredIdentifierKind?: 'register_no' | 'aadhaar' | 'unknown';
  matchConflictReason?: string;
  matchReviewId?: string;
  matchMethod?: string;
  entryKind?: 'regular' | 'walkin';
  syncedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface ExamFeeDeletePreviewStudent {
  studentId: string;
  rollNo: string;
  fullName: string;
  notificationId: string;
  notificationTitle: string;
  beforeStatus: 'Paid' | 'Not Paid' | 'Acknowledged';
  afterStatus: 'Paid' | 'Not Paid' | 'Acknowledged';
  beforeFeePaid: number;
  afterFeePaid: number;
  feeDue: number;
}

export interface ExamFeeDeletePreviewAcknowledgement {
  acknowledgementId: string;
  acknowledgementNo: string;
  notificationId: string;
  notificationTitle: string;
  studentId: string;
  rollNo: string;
  fullName: string;
  issuedAt: string;
  isPartial: boolean;
}

export interface ExamFeeDeletePreview {
  receiptCount: number;
  receipts: Array<{
    id: string;
    receiptId: string;
    receiptNo: string;
    receiptDate: string;
    rollNo: string;
    studentName: string;
    feeHead: ExamFeeHead;
    amount: number;
    paymentRef: string;
    deletedAt: string | null;
  }>;
  affectedAllocationsCount: number;
  affectedStudents: ExamFeeDeletePreviewStudent[];
  impactedAcknowledgements: ExamFeeDeletePreviewAcknowledgement[];
  requiresTypedReceiptNo: boolean;
  expectedConfirmValue: string;
}

export interface ExamFeeDeleteResult {
  deletedCount: number;
  tombstonedCount: number;
  unlinkedAllocationsCount: number;
  voidedAcknowledgements: Array<{
    id: string;
    acknowledgementNo: string;
    rollNo: string;
    studentId: string;
    notificationId: string;
    voidReason: string;
  }>;
  affectedStudents: ExamFeeDeletePreviewStudent[];
}

export interface ExamFeeRestoreResult {
  restoredId: string;
  receiptNo: string;
  tombstonesDeactivated: number;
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

export type PaperCatalogType = 'theory' | 'seminar_clinical' | 'optional';

export interface PaperCatalogRecord {
  id: string;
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
  createdAt: string;
  updatedAt: string;
}

export type ExamNotificationStatus = 'draft' | 'open' | 'closed';

export interface BatchSemesterHistoryEntry {
  previousSemester: number;
  nextSemester: number;
  previousAdditional?: number[];
  nextAdditional?: number[];
  action: 'seed' | 'confirm' | 'edit' | 'advance';
  reason: string;
  notificationId?: string;
  updatedBy: string;
  updatedAt: string;
}

export interface BatchSemesterProgressRecord {
  id: string;
  programme: 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)';
  courseKey: 'LLB' | 'BALLB';
  batch: string;
  currentSemester: number;
  additionalSemesters: number[];
  highestResultSemester: number;
  studentCount: number;
  confirmed: boolean;
  updatedBy: string;
  updatedAt: string;
  history: BatchSemesterHistoryEntry[];
}

export interface ExamLateFeeTier {
  label: string;
  fromDate: string; // YYYY-MM-DD
  toDate: string; // YYYY-MM-DD
  amount: number;
}

export interface ExamOtherFeeItem {
  label: string;
  amount: number;
  appliesTo: 'Regular' | 'Supplementary' | 'Both';
}

export interface ExamFeeScheduleRecord {
  id: string;
  notificationId: string;
  regularFeePerSemester: number;
  supplementaryTier1Fee: number;
  supplementaryTier2Fee: number;
  supplementaryTier3PlusFee: number;
  supplementarySeminarFlatFee: number;
  improvementFee: number | null;
  otherFees: ExamOtherFeeItem[];
  lateFeeTiers: ExamLateFeeTier[];
  updatedBy: string;
  updatedAt: string;
}

export type NotificationProgrammeKey = 'LLB' | 'BALLB' | 'BBALLB';

export interface UniversityFineTier {
  label: string;
  amount: number;
  dateHint: string;
  deadlineRule?: string;
  chargeToStudent: boolean;
}

export interface UniversityFeeSchedule {
  regularFee: number | null;
  backlogPerPaperFee: number | null;
  backlogMaxFee: number | null;
  registrationFee: number | null;
  fineTiers: UniversityFineTier[];
}

export interface LastChanceRule {
  year: number;
  programme: NotificationProgrammeKey;
  note: string;
  snippet?: string;
}

export interface DetectedFieldWithEvidence<T> {
  value: T;
  snippet: string;
  uncertain: boolean;
}

export interface NotificationDateHints {
  notificationDateHint: string;
  lastDateNoFineHint: string;
  ddDateHint: string;
  specialMessengerHint: string;
  fineDateHints: Array<{
    label: string;
    amount: number;
    dateHint: string;
    snippet: string;
  }>;
  examStartDateHint: string;
  snippets: string[];
}

export interface NotificationPdfParseResult {
  fileName: string;
  mimeType: string;
  fileSize: number;
  sha256: string;
  usedOcr: boolean;
  usedLlm: boolean;
  pageCount: number;
  extractedText: string;
  duplicateWarning: {
    exists: boolean;
    notificationId?: string;
    notificationTitle?: string;
    sourceDocumentId?: string;
    uploadedAt?: string;
  } | null;
  fields: {
    reference: DetectedFieldWithEvidence<string>;
    title: DetectedFieldWithEvidence<string>;
    sessionLabel: DetectedFieldWithEvidence<string>;
    programmes: DetectedFieldWithEvidence<NotificationProgrammeKey[]>;
    semesters: DetectedFieldWithEvidence<number[]>;
    universityFeeSchedule: DetectedFieldWithEvidence<UniversityFeeSchedule>;
    lastChanceRules: DetectedFieldWithEvidence<LastChanceRule[]>;
  };
  dateHints: NotificationDateHints;
}

export interface NotificationDeletePreview {
  notificationId: string;
  title: string;
  registrationsCount: number;
  matchedPaymentsCount: number;
  issuedAcknowledgementsCount: number;
  timetablesCount: number;
  sourceDocumentsCount: number;
  requiresTypedConfirmation: boolean;
  requiresReason: boolean;
}

export interface DetectedBatchOutlier {
  studentId: string;
  regNo: string;
  fullName: string;
  detectedSemester: number;
  reason: string;
}

export interface DetectedBatchSemesterSummary {
  id: string;
  programme: string;
  courseKey: 'LLB' | 'BALLB';
  notificationProgrammeKey: NotificationProgrammeKey;
  batch: string;
  majoritySemester: number;
  configuredSemester?: number;
  additionalSemesters?: number[];
  highestRegularResultSemester: number;
  activeStudentCount: number;
  regularCandidateCount: number;
  arrearCandidateCount: number;
  confirmed: boolean;
  hasConflict: boolean;
  isLastChance: boolean;
  lastChanceNote: string;
  outliers: DetectedBatchOutlier[];
  noResultsStudents: Array<{ studentId: string; regNo: string; fullName: string }>;
  warnings: string[];
}

export type CandidateStatusFilterOption = 'ALL' | 'PAID' | 'NOT_PAID' | 'ACKNOWLEDGED';

export type ComponentPendingBadge =
  | 'Supplementary pending'
  | 'Regular pending'
  | 'Both pending'
  | 'Partially paid'
  | null;

export type CandidateComponentAttentionFilter =
  | 'ALL'
  | 'NEEDS_ATTENTION'
  | 'ALLOCATION_NEEDS_CONFIRMATION'
  | 'SURPLUS_SUGGESTION'
  | 'AUTO_ISSUE_BLOCKED'
  | 'REGULAR_PAID_SUPP_PENDING'
  | 'SUPP_PAID_REGULAR_PENDING'
  | 'NEEDS_VERIFICATION'
  | 'UNALLOCATED_OVERPAID'
  | 'ACK_CONFLICT'
  | 'ACK_VOIDED_PAYMENT_MISSING';

export interface NotificationOptionalTargetSpec {
  targetKey: string;
  programmeKey: NotificationProgrammeKey;
  courseKey: 'LLB' | 'BALLB';
  programmeLabel: string;
  semester: number;
  optionalGroup: string;
  hasRegularSemester: boolean;
  options: Array<{ paperCode: string; paperName: string; officialLabel: string }>;
  selectedPaperCode?: string;
  prefilledFromTitle?: string;
  prefilledFromId?: string;
}

export interface ExamNotificationRecord {
  id: string;
  reference: string;
  title: string;
  sessionLabel: string;
  semestersByProgramme: {
    LLB: number[];
    BALLB: number[];
    BBALLB?: number[];
  };
  extraSupplementaryByProgramme: {
    LLB: number[];
    BALLB: number[];
    BBALLB?: number[];
  };
  optionalPapersByTarget?: Record<string, string>;
  maxArrearYears: number;
  maxArrearAttempts: number;
  applyFrom?: string;
  startDate: string;
  lastDateNoFine: string;
  lastDateWithFine: string;
  examStartDate: string;
  paymentWindow?: {
    applyFrom: string;
    endDate: string;
    isConfigured: boolean;
  };
  status: ExamNotificationStatus;
  batchesAdvancedAt: string;
  sourceFileName: string;
  sourceMimeType: string;
  sourceFileSize: number;
  sourceSha256?: string;
  sourceDocumentId?: string;
  hasFileCopy: boolean;
  feeSchedule: ExamFeeScheduleRecord | null;
  universityFeeSchedule?: UniversityFeeSchedule | null;
  lastChanceRules?: LastChanceRule[];
  deletedAt?: string | null;
  deletedBy?: string;
  deleteReason?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type ExamRegistrationStatus =
  | 'Eligible'
  | 'Partially Paid'
  | 'Paid'
  | 'Acknowledged'
  | 'Exempt'
  | 'Withdrawn';

export interface StudentOptionalChoiceRecord {
  id: string;
  studentId: string;
  rollNo: string;
  programme: string;
  semester: number;
  optionalGroup: string;
  paperCode: string;
  chosenBy: string;
  reason: string;
  isException?: boolean;
  source?: 'manual_exception' | 'notification_session' | 'result_history' | 'manual';
  notificationId?: string;
  updatedAt: string;
}

export interface StudentSemesterOverrideRecord {
  studentId: string;
  overrideSemester: number;
  additionalSemesters?: number[];
  reason: string;
  updatedBy: string;
  updatedAt: string;
}

export interface StudentArrearAdjustmentRecord {
  id: string;
  notificationId: string;
  studentId: string;
  semester: number;
  paperCode: string;
  paperName: string;
  action: 'add' | 'remove';
  reason: string;
  createdBy: string;
  createdAt: string;
}

export interface StudentSupplementarySelectionRecord {
  id: string;
  notificationId: string;
  studentId: string;
  selectedPaperCodes: string[];
  untickedReasons?: Record<string, string>;
  updatedBy: string;
  reason: string;
  updatedAt: string;
}

export interface SupplementarySemesterBreakdown {
  semester: number;
  paperCount: number;
  hasSeminar: boolean;
  appliedRule: 'seminar_flat' | 'tier_1' | 'tier_2' | 'tier_3_plus';
  fee: number;
  paperCodes: string[];
}

export interface ExamCandidatePaperItem {
  paperCode: string;
  paperName: string;
  officialLabel: string;
  semester: number;
  paperType: PaperCatalogType;
  optionalGroup: string;
  countsForFee: boolean;
  selected?: boolean;
  resultStatus?: string;
  grade?: string;
  attempts?: number;
  manualAdjustmentId?: string;
  manualAction?: 'add' | 'remove';
  manualReason?: string;
  optionalResolutionSource?:
    | 'session_setting'
    | 'student_exception'
    | 'earlier_record'
    | 'notification_fallback'
    | 'missing';
  needsVerification?: boolean;
  verificationNote?: string;
  untickReason?: string;
}

export interface ExamCandidateItem {
  studentId: string;
  regNo: string;
  admissionNo?: string;
  regNoPending?: boolean;
  fullName: string;
  fatherName: string;
  course: string;
  courseKey: 'LLB' | 'BALLB';
  notificationProgrammeKey?: NotificationProgrammeKey;
  batch: string;
  studentStatus: StudentStatus;
  kind: 'Regular' | 'Supplementary';
  regularSemester: number | null;
  batchCurrentSemester: number | null;
  effectiveSemester: number | null;
  semesterOverridden: boolean;
  semesterOverrideReason: string;
  isLastChance?: boolean;
  lastChanceNote?: string;
  papers: ExamCandidatePaperItem[];
  selectedPaperCodes: string[];
  semesterBreakdown: SupplementarySemesterBreakdown[];
  missingOptionalGroups: Array<{
    semester: number;
    optionalGroup: string;
    options: Array<{ paperCode: string; paperName: string }>;
  }>;
  registrationId: string | null;
  registrationStatus: ExamRegistrationStatus;
  feeDue: number | null;
  feePaid: number;
  transactionIds: string[];
  receiptNos: string[];
  acknowledgementNo: string;
  alsoSupplementarySummary?: string;
  alsoRegularSummary?: string;
  combinedFeeDue?: number;
  combinedFeePaid?: number;
  combinedDisplayStatus?: 'Paid' | 'Not Paid' | 'Acknowledged';
  pendingBadge?: ComponentPendingBadge;
  combinedAcknowledgementNo?: string;
  needsVerification?: boolean;
  hasOverpaymentWarning?: boolean;
  unallocatedSurplusAmount?: number;
  hasAckConflict?: boolean;
  ackConflictReason?: string;
  hasVoidedAckMissingPayment?: boolean;
  hasOutOfWindowMatch?: boolean;
  hasAllocationConfirmationNeeded?: boolean;
  allocationMismatchReason?: string;
  crossTypeSurplusSuggestions?: CrossTypeSurplusSuggestion[];
  autoIssueBlockedReason?: string;
  readyToIssueReason?: string;
  needsAttentionReasons?: string[];
}

export interface CandidateRegularComponent {
  semester: number;
  papers: ExamCandidatePaperItem[];
  missingOptionalGroups: ExamCandidateItem['missingOptionalGroups'];
  registrationId: string | null;
  feeDue: number;
  feePaid: number;
  balance: number;
  registrationStatus: ExamRegistrationStatus;
  transactionIds: string[];
  receiptNos: string[];
  allocatedReceipts?: CandidateAllocatedReceiptItem[];
  isLastChance?: boolean;
  lastChanceNote?: string;
  semesterOverridden: boolean;
  semesterOverrideReason: string;
  batchCurrentSemester: number | null;
}

export interface CandidateSupplementarySemesterComponent {
  semester: number;
  papers: ExamCandidatePaperItem[];
  selectedPaperCodes: string[];
  breakdown: SupplementarySemesterBreakdown | null;
  registrationId: string | null;
  feeDue: number;
  feePaid: number;
  balance: number;
  registrationStatus: ExamRegistrationStatus;
  transactionIds: string[];
  receiptNos: string[];
  allocatedReceipts?: CandidateAllocatedReceiptItem[];
  needsVerification: boolean;
}

export interface ExamAcknowledgementRecord {
  id: string;
  notificationId: string;
  studentId: string;
  rollNo: string;
  acknowledgementNo: string;
  verificationToken: string;
  isPartial: boolean;
  partialReason: string;
  regularSummary: Array<{
    semester: number;
    feeDue: number;
    feePaid: number;
    status: ExamRegistrationStatus;
    papers: Array<{
      paperCode: string;
      paperName: string;
      paperType: PaperCatalogType;
      optionalGroup?: string;
    }>;
    optionalPaperCode?: string;
    optionalPaperName?: string;
    transactionIds: string[];
    receiptNos: string[];
  }>;
  supplementarySummary: Array<{
    semester: number;
    feeDue: number;
    feePaid: number;
    status: ExamRegistrationStatus;
    appliedRule?: string;
    papers: Array<{
      paperCode: string;
      paperName: string;
      paperType: PaperCatalogType;
      optionalGroup?: string;
      optionalResolutionSource?: string;
      needsVerification?: boolean;
    }>;
    transactionIds: string[];
    receiptNos: string[];
  }>;
  optionalSummary: Array<{
    kind?: 'Regular' | 'Supplementary';
    semester: number;
    optionalGroup?: string;
    paperCode: string;
    paperName: string;
    source: string;
    needsVerification?: boolean;
  }>;
  transactionIds: string[];
  receiptNos: string[];
  totalFeeDue: number;
  totalFeePaid: number;
  status: 'Issued' | 'Voided';
  issuedBy: string;
  issuedAt: string;
  voidedBy: string;
  voidedAt: string;
  voidReason: string;
  hiddenAt?: string | null;
  hiddenBy?: string;
  hideReason?: string;
  replacesAckId?: string;
  replacesAckNo?: string;
  needsRegNoReissue?: boolean;
  currentStudentRegNo?: string;
}

export interface CombinedExamCandidate {
  studentId: string;
  regNo: string;
  admissionNo?: string;
  regNoPending?: boolean;
  fullName: string;
  fatherName: string;
  course: string;
  courseKey: 'LLB' | 'BALLB';
  notificationProgrammeKey: NotificationProgrammeKey;
  batch: string;
  studentStatus: StudentStatus;
  hasRegular: boolean;
  hasSupplementary: boolean;
  regularComponents: CandidateRegularComponent[];
  regularComponent: CandidateRegularComponent | null;
  supplementaryComponents: CandidateSupplementarySemesterComponent[];
  feeDue: number;
  feePaid: number;
  balance: number;
  overallStatus: 'Paid' | 'Not Paid' | 'Acknowledged';
  pendingBadge: ComponentPendingBadge;
  needsAttention: boolean;
  needsVerification: boolean;
  hasOverpaymentWarning?: boolean;
  unallocatedSurplusAmount?: number;
  hasAckConflict?: boolean;
  ackConflictReason?: string;
  hasVoidedAckMissingPayment?: boolean;
  hasOutOfWindowMatch?: boolean;
  hasAllocationConfirmationNeeded?: boolean;
  allocationMismatchReason?: string;
  crossTypeSurplusSuggestions?: CrossTypeSurplusSuggestion[];
  autoIssueBlockedReason?: string;
  readyToIssueReason?: string;
  needsAttentionReasons?: string[];
  acknowledgement: ExamAcknowledgementRecord | null;
  voidedAcknowledgement?: ExamAcknowledgementRecord | null;
  acknowledgementNo: string;
  transactionIds: string[];
  receiptNos: string[];
}

export interface EligibilityApiResponse {
  ok: boolean;
  rollNo: string;
  student: {
    id: string;
    regNo: string;
    fullName: string;
    fatherName: string;
    course: string;
    batch: string;
    status: StudentStatus;
  };
  notification: {
    id: string;
    reference: string;
    title: string;
    sessionLabel: string;
    applyFrom?: string;
    status?: ExamNotificationStatus;
    lastDateNoFine: string;
    lastDateWithFine: string;
    examStartDate: string;
  } | null;
  regular: {
    eligible: boolean;
    semesters: Array<{
      semester: number;
      feeDue: number;
      feePaid: number;
      balance: number;
      status: ExamRegistrationStatus;
      papers: Array<{
        paperCode: string;
        paperName: string;
        paperType: PaperCatalogType;
        optionalGroup: string;
      }>;
    }>;
    expectedFee: number;
    paidFee: number;
    balance: number;
  };
  supplementary: {
    eligible: boolean;
    semesters: Array<{
      semester: number;
      paperCount: number;
      appliedRule: string;
      feeDue: number;
      feePaid: number;
      balance: number;
      status: ExamRegistrationStatus;
      papers: Array<{
        paperCode: string;
        paperName: string;
        paperType: PaperCatalogType;
        selected: boolean;
        needsVerification?: boolean;
      }>;
    }>;
    expectedFee: number;
    paidFee: number;
    balance: number;
  };
  combined: {
    expectedFee: number;
    paidFee: number;
    balance: number;
    overallStatus: 'Paid' | 'Not Paid' | 'Acknowledged';
    pendingBadge: ComponentPendingBadge;
  };
  warnings: string[];
}

export interface ExamNotificationPreviewTarget {
  programme: string;
  courseKey: NotificationProgrammeKey;
  semester: number;
  isExtraSupplementary: boolean;
  matchedBatches: string[];
  regularCount: number;
  arrearCount: number;
  warnings?: string[];
}

export interface ExamNotificationPreviewResponse {
  targets: ExamNotificationPreviewTarget[];
  totalRegularRegistrations: number;
  totalArrearCandidates: number;
  unconfirmedBatchCount: number;
  detectedBatches?: DetectedBatchSemesterSummary[];
  warningsCount?: number;
}

export interface BatchAdvanceCandidate {
  id: string;
  programme: 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)';
  courseKey: 'LLB' | 'BALLB';
  batch: string;
  currentSemester: number;
  nextSemester: number;
  maxSemester: number;
  canAdvance: boolean;
  studentCount: number;
}

export interface ReconcileAffectedReceiptItem {
  allocationId: string;
  examFeeId: string;
  receiptId: string;
  receiptNo: string;
  receiptDate: string;
  rollNo: string;
  studentName: string;
  kind: 'Regular' | 'Supplementary';
  semester: number;
  currentAllocatedAmount: number;
  nextAllocatedAmount: number;
  action: 'unlink' | 'trim' | 'allocate';
  nextClassification: string;
  reason: string;
}

export interface ReconcileAffectedStudentItem {
  studentId: string;
  rollNo: string;
  fullName: string;
  previousFeePaid: number;
  nextFeePaid: number;
  feeDue: number;
  previousStatus: 'Paid' | 'Not Paid' | 'Acknowledged';
  nextStatus: 'Paid' | 'Not Paid' | 'Acknowledged';
  unlinkedReceipts: string[];
  addedReceipts: string[];
}

export interface ReconcileIssuedAckConflict {
  studentId: string;
  rollNo: string;
  fullName: string;
  acknowledgementNo: string;
  allocationId: string;
  receiptNo: string;
  receiptDate: string;
  allocatedAmount: number;
  reason: string;
}

export interface ReconcilePreviewResult {
  notificationId: string;
  notificationTitle: string;
  applyFrom: string;
  windowEndDate: string;
  isWindowConfigured: boolean;
  hasChanges: boolean;
  receiptsBecomingHistorical: number;
  receiptsAllocatedCount: number;
  receiptsUnlinkedTotal: number;
  allocationsTrimmedCount: number;
  studentsPaidToNotPaid: number;
  studentsNotPaidToPaid: number;
  studentsFeeReduced: number;
  issuedAckConflictsCount: number;
  protectedIssuedAckStudents?: Array<{
    studentId: string;
    rollNo: string;
    fullName: string;
    acknowledgementNo: string;
  }>;
  summaryLines: string[];
  affectedReceipts: ReconcileAffectedReceiptItem[];
  affectedStudents: ReconcileAffectedStudentItem[];
  issuedAckConflicts: ReconcileIssuedAckConflict[];
}

export interface ReadyAckPreviewItem {
  studentId: string;
  regNo: string;
  fullName: string;
  course: string;
  batch: string;
  feeDue: number;
  feePaid: number;
  reason: string;
  completedAt: string;
  isReissueFromVoided: boolean;
}

export interface ReadyAckPreviewResult {
  notificationId: string;
  notificationTitle: string;
  readyCount: number;
  items: ReadyAckPreviewItem[];
}

export interface ReconcileBatchSummary {
  id: string;
  notificationId: string;
  createdBy: string;
  createdAt: string;
  reason: string;
  undoneAt: string;
  undoneBy: string;
  summaryLines: string[];
  receiptsBecomingHistorical: number;
  studentsPaidToNotPaid: number;
}

export interface FeeAllocationTargetOption {
  registrationId: string;
  notificationId: string;
  notificationTitle: string;
  notificationStatus: ExamNotificationStatus;
  kind: 'Regular' | 'Supplementary';
  semester: number;
  feeDue: number;
  feePaid: number;
  balance: number;
  status: ExamRegistrationStatus;
  hasIssuedAck: boolean;
  isPartialAck: boolean;
  acknowledgementNo: string;
}

export interface ExamNotificationCandidatesResponse {
  notification: ExamNotificationRecord;
  regular: ExamCandidateItem[];
  arrears: ExamCandidateItem[];
  combined?: CombinedExamCandidate[];
  acknowledgements?: ExamAcknowledgementRecord[];
  missingApplyFromWarning?: boolean;
  latestReconcileBatch?: ReconcileBatchSummary | null;
  cacheVersion?: string;
  deltaSeq?: number;
  summary: {
    regularCount: number;
    arrearsCount: number;
    missingOptionalCount: number;
    feeConfigured: boolean;
    needsAttentionCount?: number;
    regPaidSuppPendingCount?: number;
    suppPaidRegPendingCount?: number;
    acknowledgementCount?: number;
    needsVerificationCount?: number;
    overpaidCount?: number;
    ackConflictCount?: number;
    voidedAckMissingPaymentCount?: number;
    hiddenAcknowledgementCount?: number;
    outOfWindowMatchCount?: number;
    allocationNeedsConfirmationCount?: number;
    surplusSuggestionCount?: number;
    autoIssueBlockedCount?: number;
  };
}

export interface PaymentCleanupAffectedStudent {
  studentId: string;
  rollNo: string;
  fullName: string;
  notificationId: string;
  notificationTitle: string;
  beforeStatus: 'Paid' | 'Not Paid' | 'Acknowledged';
  afterStatus: 'Paid' | 'Not Paid' | 'Acknowledged';
  beforeFeePaid: number;
  afterFeePaid: number;
  unlinkedReceipts: string[];
  reason: string;
}

export interface PaymentCleanupAckConflict {
  notificationId: string;
  notificationTitle: string;
  studentId: string;
  rollNo: string;
  fullName: string;
  acknowledgementNo: string;
  allocationId: string;
  receiptNo: string;
  receiptDate: string;
  allocatedAmount: number;
  reason: string;
}

export interface PaymentCleanupReport {
  id: string;
  runId: string;
  ranAt: string;
  receiptsHistoricalCount: number;
  studentsChangedCount: number;
  affectedStudents: PaymentCleanupAffectedStudent[];
  issuedAckConflicts: PaymentCleanupAckConflict[];
  bannerDismissedAt: string;
  bannerDismissedBy: string;
  hasImpact: boolean;
}

export interface CandidateReceiptExplanationItem {
  examFeeId: string;
  receiptId: string;
  receiptNo: string;
  receiptDate: string;
  feeHead: ExamFeeHead;
  feeType: ExamFeeType;
  amount: number;
  paymentMode: string;
  paymentRef: string;
  decision: 'counted' | 'not_counted';
  allocatedAmount: number;
  allocations?: Array<{
    kind: string;
    semester: number;
    allocatedAmount: number;
    matchMode: 'auto' | 'manual';
  }>;
  reason: string;
  allocatedNotificationId?: string;
  allocatedNotificationTitle?: string;
  classification?: string;
}

export interface CandidatePaymentExplanationPayload {
  notificationId: string;
  notificationTitle: string;
  studentId: string;
  regNo: string;
  fullName: string;
  applyFrom: string;
  windowEndDate: string;
  isWindowConfigured: boolean;
  totalDue: number;
  totalAllocated: number;
  totalSurplus: number;
  receipts: CandidateReceiptExplanationItem[];
}

export interface RevaluationSelectedPaper {
  semester: number;
  paperCode: string;
  paperName: string;
  paperType?: 'theory' | 'seminar_clinical' | 'optional' | '';
  grade?: string;
  totalMarks?: number;
  status?: string;
  currentGrade?: string;
  currentTotalMarks?: number;
  currentStatus?: string;
  clearedThrough?: string;
  outcomeStatus?: 'Cleared via RV' | 'Cleared' | 'Grade Changed' | 'No Change';
}

export type RevaluationApplicationStatus = 'Applied' | 'Paid' | 'Acknowledged' | 'Withdrawn';

export interface RevaluationAllocatedReceiptItem {
  allocationId: string;
  examFeeId: string;
  receiptId: string;
  receiptNo: string;
  receiptDate: string;
  feeHead: ExamFeeHead;
  amount: number;
  allocatedAmount: number;
  paymentMode: string;
  paymentRef: string;
  matchMode: 'auto' | 'manual';
}

export interface RevaluationApplicationRecord {
  id: string;
  notificationId: string;
  studentId: string;
  rollNo: string;
  fullName: string;
  course: string;
  batch: string;
  semesters: number[];
  selectedPapers: RevaluationSelectedPaper[];
  subjectCount: number;
  feePerSubject: number;
  feeDue: number;
  feePaid: number;
  status: RevaluationApplicationStatus;
  rvOutcomeSummary?: 'Cleared' | 'Changed' | 'No Change';
  transactionIds: string[];
  receiptNos: string[];
  allocations: RevaluationAllocatedReceiptItem[];
  acknowledgementNo: string;
  verificationToken: string;
  issuedBy: string;
  issuedAt: string;
  notes: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface RevaluationSemesterSummaryItem {
  semester: number;
  papers: RevaluationSelectedPaper[];
  feeDue: number;
}

export interface RevaluationAcknowledgementRecord {
  id: string;
  acknowledgementNo: string;
  verificationToken: string;
  notificationId: string;
  applicationId: string;
  studentId: string;
  rollNo: string;
  semesters: number[];
  selectedPapers: RevaluationSelectedPaper[];
  semesterSummary: RevaluationSemesterSummaryItem[];
  feePerSubject: number;
  totalFeeDue: number;
  totalFeePaid: number;
  receiptNos: string[];
  transactionIds: string[];
  issuedBy: string;
  issuedAt: string;
  status: 'Issued' | 'Voided';
  voidedBy?: string;
  voidedAt?: string;
  voidReason?: string;
  hiddenAt?: string | null;
  hiddenBy?: string;
  hideReason?: string;
  replacesAckId?: string;
  replacesAckNo?: string;
}

export interface RevaluationSemesterWindowItem {
  courseKey: 'LLB' | 'BALLB';
  programmeLabel: string;
  semester: number;
  releaseDate: string;
  revaluationStartDate: string;
  revaluationEndDate: string;
  windowStatus: 'Awaiting' | 'Open' | 'Expired';
  daysRemaining: number | null;
  source: 'AKNU Portal Fetch' | 'Exam Timetable' | '';
}

export interface RevaluationExamEligibilityItem {
  notification: ExamNotificationRecord;
  resultsReleased: boolean;
  acceptingApplications?: boolean;
  releaseReason: string;
  releasedSemestersByProgramme: {
    LLB: number[];
    BALLB: number[];
  };
  openSemestersByProgramme?: {
    LLB: number[];
    BALLB: number[];
  };
  semesterWindows?: RevaluationSemesterWindowItem[];
  applicationsCount: number;
  paidOrAckCount: number;
}

export interface RevaluationStudentSubjectOption {
  semester: number;
  paperCode: string;
  paperName: string;
  paperType?: 'theory' | 'seminar_clinical' | 'optional' | '';
  grade?: string;
  totalMarks?: number;
  status?: string;
}

export interface RevaluationCandidateSearchEntry {
  studentId: string;
  regNo: string;
  fullName: string;
  course: string;
  batch: string;
  availableSemesters: number[];
  subjectsBySemester: Record<number, RevaluationStudentSubjectOption[]>;
}

export interface RevaluationReceiptItem {
  id: string;
  receiptId: string;
  receiptNo: string;
  receiptDate: string;
  academicYear: string;
  feeHead: ExamFeeHead;
  feeType: ExamFeeType;
  amount: number;
  allocatedAmount: number;
  unallocatedAmount: number;
  paymentMode: string;
  paymentRef: string;
  counter: string;
  rollNo: string;
  studentName: string;
  matchedStudentId: string;
  matched: boolean;
  classification: string;
  syncedAt: string;
}

export interface RevaluationDashboardResponse {
  notification: ExamNotificationRecord;
  resultsReleased: boolean;
  acceptingApplications?: boolean;
  releaseReason: string;
  releasedSemestersByProgramme: {
    LLB: number[];
    BALLB: number[];
  };
  openSemestersByProgramme?: {
    LLB: number[];
    BALLB: number[];
  };
  semesterWindows?: RevaluationSemesterWindowItem[];
  applications: RevaluationApplicationRecord[];
  receipts: RevaluationReceiptItem[];
  acknowledgements: RevaluationAcknowledgementRecord[];
  candidates: RevaluationCandidateSearchEntry[];
  summary: {
    totalApplications: number;
    appliedCount: number;
    paidCount: number;
    acknowledgedCount: number;
    totalSubjects: number;
    totalDue: number;
    totalPaid: number;
  };
}

export interface AutomationPrefsConfig {
  autoLinkFeesOnStudentSave: boolean;
  autoSyncStaleClassifications: boolean;
  dailySummaryEnabled: boolean;
  autoIssueAckWhenPaid?: boolean;
  autoIssueAckEnabledSince?: string;
  autoLinkNameThreshold?: number;
  walkinExactNameThreshold?: number;
  walkinConflictNameThreshold?: number;
  walkinTypoNameThreshold?: number;
  pendingRegNoMaxDays?: number;
  unmatchedWalkinMaxDays?: number;
}

export interface SharedScholarshipRulesConfig {
  eligibleCastes: string[];
  eligibleQuotas: string[];
  includeEwsSpecialCategory: boolean;
  maxArrearsAllowed: number;
  minCgpa: number;
  requireAadhaar: boolean;
  excludeDiscontinued: boolean;
}

export interface AutomationSettingsPayload {
  prefs: AutomationPrefsConfig;
  scholarshipRules: SharedScholarshipRulesConfig;
  updatedAt?: string;
  updatedBy?: string;
}

export interface AutomationRunItemRecord {
  id: string;
  runId: string;
  entityType: 'student' | 'exam_fee';
  entityId: string;
  entityLabel: string;
  actionLabel: string;
  beforeData: Record<string, unknown>;
  afterData: Record<string, unknown>;
  reverted: boolean;
  createdAt: string;
}

export interface AutomationRunRecord {
  id: string;
  jobKey: string;
  title: string;
  triggerSource: string;
  actorUsername: string;
  status: 'applied' | 'reverted' | 'partial_reverted';
  summary: string;
  affectedCount: number;
  revertedAt: string | null;
  revertedBy: string;
  revertReason: string;
  createdAt: string;
  items?: AutomationRunItemRecord[];
}

export interface DailySummaryReport {
  summaryDate: string;
  generatedAt: string;
  generatedBy: string;
  feeCounter: {
    lastSyncedAt: string;
    todayCount: number;
    todayTotal: number;
    yesterdayCount: number;
    yesterdayTotal: number;
    byHeadToday: Array<{ feeHead: string; count: number; total: number }>;
    unmatchedCount: number;
    unmatchedReceipts: Array<{
      id: string;
      receiptNo: string;
      rollNo: string;
      studentName: string;
      feeHead: string;
      amount: number;
      receiptDate: string;
    }>;
    unallocatedOrOverpaidCount: number;
    tombstonedCount: number;
  };
  examsAndRevaluation: {
    openNotificationsCount: number;
    activeRevaluationWindows: Array<{
      notificationId: string;
      notificationTitle: string;
      courseKey: string;
      semester: number;
      releaseDate: string;
      revaluationEndDate: string;
      daysRemaining: number;
      applicationsCount: number;
      paidCount: number;
    }>;
    overdueExamSchedulesCount: number;
  };
  studentsAndQuality: {
    activeStudents: number;
    discontinuedCount: number;
    staleClassificationsCount: number;
    nameMismatchReceiptsCount: number;
    duplicateGroupsCount: number;
    missingApaarsCount: number;
    missingAadhaarCount: number;
    missingMobileCount: number;
  };
  systemHealth: {
    sessionSecretConfigured: boolean;
    examFeeApiKeyConfigured: boolean;
    ollamaConfiguredModel: string;
    ollamaBaseUrl: string;
    latestLocalBackupAt: string | null;
  };
  recentRuns: AutomationRunRecord[];
}

export type StudentIdentifierType =
  | 'admission_no'
  | 'register_no'
  | 'aadhaar'
  | 'aadhaar_variant'
  | 'fee_counter_roll';

export interface StudentIdentifierSummary {
  id: string;
  studentId: string;
  type: StudentIdentifierType;
  maskedValue: string;
  last4: string;
  source: string;
  createdAt: string;
  isPrimary: boolean;
}

export type FeeMatchReviewStatus =
  | 'auto_linked'
  | 'pending_review'
  | 'conflict'
  | 'confirmed'
  | 'rejected'
  | 'unmatched';

export interface FeeMatchCandidateSuggestion {
  studentId: string;
  regNo: string;
  admissionNo: string;
  fullName: string;
  fatherName: string;
  course: string;
  batch: string;
  aadhaarMasked: string;
  aadhaarDistance: number | null;
  nameScore: number;
  fatherScore: number;
  courseBatchMatch: boolean | null;
  reason: string;
}

export interface FeeMatchReviewRecord {
  id: string;
  examFeeId: string;
  receiptId: string;
  receiptNo: string;
  receiptDate: string;
  feeHead: string;
  feeType: string;
  amount: number;
  entryKind?: 'regular' | 'walkin';
  enteredKind: 'register_no' | 'aadhaar' | 'unknown';
  enteredMasked: string;
  verhoeffValid: boolean | null;
  studentName: string;
  fatherName: string;
  course: string;
  batch: string;
  status: FeeMatchReviewStatus;
  matchedStudentId: string;
  matchedStudentName?: string;
  matchedStudentRegNo?: string;
  matchedStudentAdmissionNo?: string;
  matchMethod: string;
  aadhaarDistance: number | null;
  nameScore: number | null;
  fatherScore: number | null;
  courseBatchMatch: boolean | null;
  conflictReason: string;
  candidates: FeeMatchCandidateSuggestion[];
  resolvedBy: string;
  resolvedAt: string;
  resolutionNote: string;
  createdAt: string;
  updatedAt: string;
}

export interface FirstYearUploadPreviewRow {
  rowNumber: number;
  status: 'valid' | 'error' | 'duplicate';
  errors: string[];
  warnings?: string[];
  duplicateReason: string;
  duplicateOfStudentId?: string;
  admissionNo: string;
  fullName: string;
  fatherName: string;
  dob: string;
  gender: string;
  aadhaarMasked: string;
  verhoeffValid: boolean | null;
  course: string;
  batch: string;
  mobile: string;
  email: string;
  caste: string;
  district: string;
  state: string;
  pinCode: string;
  admissionCategory?: string;
  aadhaarConsentNote?: string;
}

export interface FirstYearUploadPreviewResult {
  aadhaarKeyConfigured: boolean;
  totalRows: number;
  validCount: number;
  errorCount: number;
  duplicateCount: number;
  rows: FirstYearUploadPreviewRow[];
}

export interface FirstYearUploadBatchRecord {
  id: string;
  fileName: string;
  importedCount: number;
  createdBy: string;
  createdAt: string;
  undoneAt: string | null;
  undoneBy: string;
  undoReason: string;
}

export type ExamFeePushStatus =
  | 'linked'
  | 'auto_linked_corrected'
  | 'review'
  | 'conflict'
  | 'unmatched'
  | 'duplicate_ignored'
  | 'invalid';

export interface ExamFeePushItemResult {
  receipt_no: string;
  fee_head: string;
  status: ExamFeePushStatus;
  reason: string;
  fee_type_note?: string;
}

export interface ExamFeePushDiagnostics {
  lastPushMs: number | null;
  avgPushMs: number | null;
  p95PushMs: number | null;
  sampleCount: number;
  lastPushAt: string | null;
  lastPushItems: number;
}

export type RegNoMappingStatus =
  | 'matched'
  | 'already_has_reg_no'
  | 'ambiguous'
  | 'not_found'
  | 'duplicate_reg_no'
  | 'invalid_format';

export interface RegNoMappingPreviewRow {
  rowNumber: number;
  status: RegNoMappingStatus;
  reason: string;
  admissionNo: string;
  aadhaarMasked: string;
  fullName: string;
  fatherName: string;
  dob: string;
  registerNo: string;
  matchedStudentId: string;
  matchedStudentName: string;
  existingRegNo: string;
  course: string;
  batch: string;
  candidateCount: number;
}

export interface RegNoMappingPreviewResult {
  totalRows: number;
  matchedCount: number;
  alreadyHasRegNoCount: number;
  ambiguousCount: number;
  notFoundCount: number;
  duplicateRegNoCount: number;
  invalidFormatCount: number;
  rows: RegNoMappingPreviewRow[];
}

export interface RegNoMappingBatchRecord {
  id: string;
  fileName: string;
  matchedCount: number;
  createdBy: string;
  createdAt: string;
  undoneAt: string | null;
  undoneBy: string;
  undoReason: string;
}

export interface FeeCounterCorrectionItem {
  examFeeId: string;
  reviewId: string;
  receiptNo: string;
  receiptDate: string;
  counter: string;
  feeHead: string;
  feeType: string;
  amount: number;
  entryKind: 'regular' | 'walkin';
  studentId: string;
  studentRegNo: string;
  studentAdmissionNo: string;
  recordName: string;
  enteredName: string;
  nameScore: number | null;
  recordAadhaarMasked: string;
  enteredAadhaarMasked: string;
  aadhaarDistance: number | null;
  matchMethod: string;
  correctionType: 'aadhaar_differs' | 'name_differs' | 'both_differ';
  resolvedBy: string;
  resolvedAt: string;
}

export interface NeedsAttentionFeedPayload {
  thresholds: {
    pendingRegNoMaxDays: number;
    unmatchedWalkinMaxDays: number;
  };
  counts: {
    pendingRegNoOverdue: number;
    duplicateRegNos: number;
    mappingConflicts: number;
    aadhaarConflicts: number;
    invalidChecksumNoCandidate: number;
    unmatchedWalkinOverdue: number;
    overpaidOrUnallocatedReceipts: number;
    total: number;
  };
  pendingRegNoOverdue: Array<{
    studentId: string;
    admissionNo: string;
    fullName: string;
    course: string;
    batch: string;
    createdAt: string;
    daysPending: number;
  }>;
  duplicateRegNos: Array<{
    regNo: string;
    students: Array<{
      studentId: string;
      admissionNo: string;
      fullName: string;
      course: string;
      batch: string;
    }>;
  }>;
  mappingConflicts: Array<{
    batchId: string;
    fileName: string;
    createdAt: string;
    unresolvedCount: number;
  }>;
  aadhaarConflicts: Array<{
    reviewId: string;
    examFeeId: string;
    receiptNo: string;
    receiptDate: string;
    amount: number;
    enteredMasked: string;
    enteredName: string;
    conflictReason: string;
  }>;
  invalidChecksumNoCandidate: Array<{
    reviewId: string;
    examFeeId: string;
    receiptNo: string;
    receiptDate: string;
    amount: number;
    enteredMasked: string;
    enteredName: string;
  }>;
  unmatchedWalkinOverdue: Array<{
    examFeeId: string;
    reviewId: string;
    receiptNo: string;
    receiptDate: string;
    amount: number;
    enteredMasked: string;
    enteredName: string;
    daysOld: number;
  }>;
  overpaidOrUnallocatedReceipts: Array<{
    examFeeId: string;
    receiptNo: string;
    receiptDate: string;
    studentId: string;
    rollNo: string;
    studentName: string;
    feeHead: string;
    feeType: string;
    amount: number;
    allocatedAmount: number;
    unallocatedAmount: number;
    classification: string;
    reason: string;
  }>;
}

export interface NotificationDdReport {
  notification: {
    id: string;
    title: string;
    reference: string;
    sessionLabel: string;
    status: ExamNotificationStatus;
    examStartDate: string;
  };
  summary: {
    totalCandidates: number;
    paidOrAckCandidates: number;
    missingRegNoCandidates: number;
    regularCandidateCount: number;
    regularExpectedTotal: number;
    regularPaidTotal: number;
    supplementaryCandidateCount: number;
    supplementaryExpectedTotal: number;
    supplementaryPaidTotal: number;
    grandExpectedTotal: number;
    grandPaidTotal: number;
  };
  breakdownByProgrammeBatch: Array<{
    programme: string;
    batch: string;
    kind: 'Regular' | 'Supplementary';
    semesterLabel: string;
    candidateCount: number;
    paidCount: number;
    missingRegNoCount: number;
    expectedTotal: number;
    paidTotal: number;
  }>;
  missingRegNoStudents: Array<{
    studentId: string;
    admissionNo: string;
    fullName: string;
    fatherName: string;
    course: string;
    batch: string;
    aadhaarMasked: string;
    kindSummary: string;
    feeDue: number;
    feePaid: number;
    overallStatus: 'Paid' | 'Not Paid' | 'Acknowledged';
    acknowledgementNo: string;
  }>;
}

