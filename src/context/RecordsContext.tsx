import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  approximateMarksForGrade,
  bloodCanon,
  canonicalCohortKey,
  classifyStudentClass,
  cleanAdmissionCategory,
  cleanDistrict,
  cleanPhone,
  cleanState,
  computeCohortProgressMap,
  courseKeyOf,
  currentAcademicSession,
  decodeRegNo,
  defaultBatchForCourse,
  evaluateStudentDiscontinuation,
  extractPaperNoFromCode,
  findCatalogPaper,
  foldAknuRowsToPapers,
  formatBatchForStartYear,
  gradeFromMarks,
  gradePointForLetter,
  normalizeResultDateIso,
  normKey,
  normProgramme,
  parseBatchSpan,
  resolvePaperMaxMarks,
  splitMarksByPaperSpec,
  summarizeStudentPapers,
  totalSemestersForCourse,
  type AknuIncomingRow,
  type CohortProgressInfo,
} from '../data/aknuCatalog';
import type {
  AuditLogRecord,
  AuthUser,
  AutomationPrefsConfig,
  AutomationRunRecord,
  AutomationSettingsPayload,
  BatchAdvanceCandidate,
  BatchSemesterProgressRecord,
  BulkPhotoInvalidItem,
  BulkPhotoMatchedItem,
  BulkPhotoUnmatchedItem,
  BulkPhotoUploadResult,
  CandidatePaymentExplanationPayload,
  CohortSummary,
  DailySummaryReport,
  ExamAcknowledgementRecord,
  ExamFeeDeletePreview,
  ExamFeeDeleteResult,
  ExamFeePushDiagnostics,
  ExamFeeRecord,
  ExamFeeRestoreResult,
  ExamLateFeeTier,
  ExamNotificationCandidatesResponse,
  ExamNotificationPreviewResponse,
  ExamNotificationRecord,
  ExamNotificationStatus,
  ExamOtherFeeItem,
  ExamPaperSlot,
  ExamScheduleRecord,
  FeeAllocationTargetOption,
  FeeCounterCorrectionItem,
  FeeMatchReviewRecord,
  FirstYearUploadBatchRecord,
  FirstYearUploadPreviewResult,
  IssueType,
  LastChanceRule,
  NavPage,
  NeedsAttentionFeedPayload,
  NotificationDdReport,
  NotificationDeletePreview,
  NotificationPdfParseResult,
  PaperCatalogRecord,
  PaperResultRecord,
  ParsedTimetableResponse,
  PaymentCleanupReport,
  ReadmissionCorrectionInput,
  ReadmissionCorrectionRecord,
  ReadmissionHistoryRecord,
  ReadyAckPreviewResult,
  ReconcilePreviewResult,
  RegNoMappingBatchRecord,
  RegNoMappingPreviewResult,
  RevaluationAcknowledgementRecord,
  RevaluationApplicationRecord,
  RevaluationApplicationStatus,
  RevaluationDashboardResponse,
  RevaluationExamEligibilityItem,
  SavedReadmissionOrder,
  SavedReadmissionOrderEntry,
  SharedScholarshipRulesConfig,
  StudentIdentifierSummary,
  StudentRecord,
  StudentStatus,
  SyncLogRecord,
  UniversityFeeSchedule,
  UserPermissions,
  UserRole,
} from '../types/academic';
import {
  cleanRegNoDigits,
  computeContinuingBatch,
  type ParsedReadmissionOrder,
} from '../utils/readmission';
import {
  NavigationController,
  clearRouteFiltersFromSession,
  extractRgilHistoryState,
  getBrowserAdapter,
  parseHashUrl,
  type ExamHubSection,
  type NavigateOptions,
  type ParsedAppRoute,
  type RgilHistoryState,
  type RouteKey,
} from '../utils/navigationState';
import { mapStudentSpreadsheetRows } from '../utils/spreadsheet';
import { makeId } from '../utils/id';
import {
  shouldPollOnFallback,
  type ExamLiveEventMessage,
  type LiveSyncConnectionStatus,
} from '../utils/liveSync';

export interface ReadmissionApplyItem {
  existingStudentId?: string;
  regNo: string;
  fullName: string;
  course: string;
  originalBatch: string;
  continuingBatch: string;
  targetStatus: StudentStatus;
  readmittedSemester: number;
  readmittedAcademicYear: string;
  breakOfStudyYears: string;
  readmissionRemarks: string;
  transferStatus: 'Readmitted' | 'Transferred In' | 'Transferred Out';
  transferCollege?: string;
  orderNo: string;
  orderDate: string;
}

export interface StudentFilterPreset {
  course?: string;
  batch?: string;
  status?: string;
  birthMonth?: number;
  search?: string;
}

export interface AknuLookupResponse {
  ok: boolean;
  latest: unknown;
  extra: unknown;
  extraConfigured: boolean;
  extraError: string | null;
  parsed: {
    rows: AknuIncomingRow[];
    name: string;
    partial: boolean;
    note: string;
  };
}

export interface AknuBatchJobStatus {
  id: string;
  running: boolean;
  cancel: boolean;
  total: number;
  done: number;
  ok: number;
  failed: number;
  empty: number;
  partial: number;
  current: string;
  startedAt: string;
  finishedAt: string | null;
  errors: { regNo: string; error: string }[];
  resultsByReg?: Record<
    string,
    { rows: AknuIncomingRow[]; name: string; partial: boolean; note: string }
  >;
}

const EMPTY_PERMISSIONS: UserPermissions = {
  canView: false,
  canAdd: false,
  canEdit: false,
  canDelete: false,
  canBulkUpload: false,
  canAknuSync: false,
  canExport: false,
};

interface RecordsContextValue {
  user: AuthUser | null;
  authReady: boolean;
  needsInitialSetup: boolean;
  isSuperAdmin: boolean;
  permissions: UserPermissions;
  hasPermission: (perm: keyof UserPermissions) => boolean;
  isLoadingRecords: boolean;

  initializeSuperAdmin: (input: {
    username: string;
    fullName: string;
    password: string;
  }) => Promise<void>;
  signIn: (username: string, password: string) => Promise<void>;
  signOutUser: () => Promise<void>;
  changeOwnCredentials: (input: {
    currentPassword: string;
    newPassword?: string;
    newUsername?: string;
    newFullName?: string;
  }) => Promise<void>;

  staffUsers: AuthUser[];
  auditLogs: AuditLogRecord[];
  refreshStaffUsers: () => Promise<void>;
  refreshAuditLogs: () => Promise<void>;
  createStaffUser: (input: {
    username: string;
    fullName: string;
    password: string;
    role: UserRole;
    mustChangePassword?: boolean;
    permissions: UserPermissions;
  }) => Promise<AuthUser>;
  updateStaffUser: (
    userId: string,
    patch: {
      fullName?: string;
      role?: UserRole;
      isActive?: boolean;
      unlockAccount?: boolean;
      resetPassword?: string;
      mustChangePassword?: boolean;
      permissions?: Partial<UserPermissions>;
    },
  ) => Promise<void>;
  deleteStaffUser: (userId: string) => Promise<void>;
  revokeStaffSessions: (userId: string) => Promise<void>;

  currentPage: NavPage;
  currentRoute: ParsedAppRoute;
  historyState: RgilHistoryState | null;
  navigationNonce: number;
  selectedStudentId: string;
  studentPreset: StudentFilterPreset;
  navigate: (page: NavPage, options?: NavigateOptions) => void;
  updateRouteQuery: (
    query: Record<string, string | number | boolean | null | undefined>,
    options?: {
      push?: boolean;
      highlightId?: string;
      openGroups?: string[];
      persistToSession?: boolean;
    },
  ) => ParsedAppRoute;
  snapshotListState: (patch: {
    scrollY?: number;
    highlightId?: string;
    openGroups?: string[];
  }) => void;
  consumeRowHighlight: () => void;
  goBack: (fallbackRouteKey?: RouteKey) => void;
  resetRouteFilters: (
    routeKey: RouteKey,
    defaultsQuery?: Record<string, string | number | boolean | null | undefined>,
  ) => void;

  students: StudentRecord[];
  activeStudents: StudentRecord[];
  results: PaperResultRecord[];
  syncLogs: SyncLogRecord[];
  examFees: ExamFeeRecord[];
  examFeesLastSynced: string | null;
  examFeesError: string | null;
  liveSyncStatus: LiveSyncConnectionStatus;
  liveLastSyncedAt: string | null;
  liveEventSeq: number;
  lastLiveEvent: ExamLiveEventMessage | null;
  examFeeDiagnostics: ExamFeePushDiagnostics | null;
  fetchExamFeeDiagnostics: () => Promise<ExamFeePushDiagnostics | null>;
  refreshExamFees: () => Promise<void>;
  fetchExamFeesLedger: (includeDeleted?: boolean) => Promise<{
    items: ExamFeeRecord[];
    deletedCount: number;
    lastSynced: string | null;
  }>;
  previewDeleteExamFees: (ids: string[]) => Promise<ExamFeeDeletePreview>;
  softDeleteExamFee: (input: {
    id: string;
    reason: string;
    confirmReceiptNo?: string;
    confirmText?: string;
  }) => Promise<ExamFeeDeleteResult>;
  bulkSoftDeleteExamFees: (input: {
    ids: string[];
    reason: string;
    confirmReceiptNo?: string;
    confirmText?: string;
  }) => Promise<ExamFeeDeleteResult>;
  restoreExamFee: (input: { id: string; reason: string }) => Promise<ExamFeeRestoreResult>;
  selectedStudent: StudentRecord | undefined;

  flaggedStudents: StudentRecord[];
  decemberBirthdays: StudentRecord[];
  cohortSummaries: CohortSummary[];
  cohortProgressMap: Map<string, CohortProgressInfo>;

  metrics: {
    totalEnrolled: number;
    clearedAll: number;
    pendingArrears: number;
    overallPassRate: string;
    correctionsCount: number;
    totalPapers: number;
    passedPapers: number;
    failedOrAbsentPapers: number;
    paperPassRate: string;
    avgCgpa: string;
    rankedStudentsCount: number;
    dataHealthPct: string;
    discontinuedCount: number;
  };

  addStudent: (
    input: Partial<StudentRecord> & { regNo?: string; fullName: string; course: string; batch: string },
  ) => Promise<void>;
  updateStudent: (studentId: string, patch: Partial<StudentRecord>) => Promise<void>;
  fetchAadhaarKeyStatus: () => Promise<boolean>;
  fetchStudentIdentifiers: (studentId: string) => Promise<{
    studentId: string;
    regNo: string;
    regNoPending: boolean;
    admissionNo: string;
    aadhaarMasked: string;
    aadhaarConsentNote: string;
    hasStoredAadhaar: boolean;
    identifiers: StudentIdentifierSummary[];
  }>;
  revealStudentAadhaar: (
    studentId: string,
    reason: string,
  ) => Promise<{
    aadhaarNumber: string;
    formatted: string;
    masked: string;
    last4: string;
    consentNote: string;
  }>;
  deleteStudentAadhaar: (studentId: string, reason: string) => Promise<void>;
  fetchFeeMatchReviews: (status?: string) => Promise<{
    items: FeeMatchReviewRecord[];
    counts: Record<string, number>;
  }>;
  confirmFeeMatchReview: (
    reviewId: string,
    input: { studentId: string; note?: string; saveAadhaarVariant?: boolean },
  ) => Promise<{ review: FeeMatchReviewRecord; variantAdded: boolean; reconciledNotifications: number }>;
  rejectFeeMatchReview: (reviewId: string, reason: string) => Promise<{ review: FeeMatchReviewRecord }>;
  createStudentFromFeeReview: (
    reviewId: string,
    input: {
      admissionNo: string;
      fullName?: string;
      fatherName?: string;
      dob?: string;
      gender?: string;
      course?: string;
      batch?: string;
      mobile?: string;
      aadhaarConsentNote?: string;
    },
  ) => Promise<{
    student: StudentRecord;
    review: FeeMatchReviewRecord;
    reconciledNotifications: number;
  }>;
  unlinkFeeMatch: (
    idOrReviewId: string,
    reason?: string,
  ) => Promise<{
    examFeeId: string;
    unlinkedAllocationsCount: number;
    review: FeeMatchReviewRecord;
  }>;
  previewFirstYearStudents: (rows: Record<string, unknown>[]) => Promise<FirstYearUploadPreviewResult>;
  importFirstYearStudents: (input: {
    rows: Record<string, unknown>[];
    fileName?: string;
    skipInvalidAndDuplicates?: boolean;
  }) => Promise<{
    batchId: string;
    importedCount: number;
    skippedCount: number;
    autoLinkedFeesCount: number;
    students: StudentRecord[];
  }>;
  fetchFirstYearBatches: () => Promise<FirstYearUploadBatchRecord[]>;
  undoFirstYearBatch: (
    batchId: string,
    reason?: string,
  ) => Promise<{ batchId: string; removedStudentsCount: number; unlinkedFeesCount: number }>;
  previewRegNoMapping: (rows: Record<string, unknown>[]) => Promise<RegNoMappingPreviewResult>;
  applyRegNoMapping: (input: {
    rows: Record<string, unknown>[];
    fileName?: string;
  }) => Promise<{
    batchId: string;
    matchedCount: number;
    autoLinkedFeesCount: number;
    reconciledNotificationsCount: number;
    preview: RegNoMappingPreviewResult;
  }>;
  fetchRegNoMappingBatches: () => Promise<RegNoMappingBatchRecord[]>;
  undoRegNoMappingBatch: (
    batchId: string,
    reason?: string,
  ) => Promise<{ batchId: string; revertedStudentsCount: number }>;
  fetchFeeCounterCorrections: () => Promise<FeeCounterCorrectionItem[]>;
  fetchNeedsAttentionFeed: () => Promise<NeedsAttentionFeedPayload>;
  setStudentDiscontinuation: (
    studentId: string,
    input: {
      status: StudentStatus;
      discontinuedReason?: string;
      discontinuedSemester?: number;
      breakOfStudyAvailed?: boolean;
      statusManuallyEdited?: boolean;
    },
  ) => Promise<void>;
  reEvaluateStudentStatus: (
    studentId: string,
    options?: { isRegularBatchCheck?: boolean; expectedSemester?: number },
  ) => Promise<void>;
  deleteStudent: (studentId: string) => Promise<void>;
  mergeFieldValues: (
    field: 'district' | 'caste' | 'admissionCategory',
    variants: string[],
    targetValue: string,
  ) => Promise<number>;
  autoTidyRecords: () => Promise<number>;
  bulkImportStudents: (rows: Record<string, unknown>[]) => Promise<{ added: number; updated: number; skipped: number }>;
  bulkImportResults: (rows: Record<string, unknown>[]) => Promise<{ imported: number }>;
  bulkUploadStudentPhotos: (
    files: File[],
    onProgress?: (done: number, total: number) => void,
  ) => Promise<BulkPhotoUploadResult>;
  uploadStudentPhoto: (studentId: string, file: File) => Promise<string>;
  deleteStudentPhoto: (studentId: string) => Promise<void>;
  parseReadmissionOrder: (input: {
    fileName: string;
    mimeType: string;
    dataBase64: string;
    defaultAcademicYear?: string;
    mode?: 'offline-ollama' | 'offline-fast' | 'local';
  }) => Promise<ParsedReadmissionOrder>;
  applyReadmissionUpdates: (input: {
    orderNo: string;
    orderDate: string;
    academicYear: string;
    subject?: string;
    parserUsed?: string;
    entries?: SavedReadmissionOrderEntry[];
    sourceFile?: {
      fileName: string;
      mimeType: string;
      dataBase64: string;
    } | null;
    items: ReadmissionApplyItem[];
    corrections?: ReadmissionCorrectionInput[];
  }) => Promise<{
    updatedCount: number;
    addedCount: number;
    historyAddedCount?: number;
    skippedDuplicateHistoryCount?: number;
    savedCorrectionsCount?: number;
    savedOrder?: SavedReadmissionOrder;
  }>;
  savedReadmissionOrders: SavedReadmissionOrder[];
  refreshReadmissionOrders: () => Promise<void>;
  fetchReadmissionOrderFile: (orderId: string) => Promise<{ blob: Blob; mimeType: string; fileName: string }>;
  deleteSavedReadmissionOrder: (orderId: string) => Promise<void>;
  fetchStudentReadmissionHistory: (studentId: string) => Promise<ReadmissionHistoryRecord[]>;
  fetchReadmissionCorrections: () => Promise<ReadmissionCorrectionRecord[]>;
  deleteReadmissionCorrection: (id: string) => Promise<void>;
  examSchedules: ExamScheduleRecord[];
  refreshExamSchedules: () => Promise<void>;
  parseExamTimetable: (input: {
    fileName: string;
    mimeType: string;
    dataBase64: string;
  }) => Promise<ParsedTimetableResponse>;
  saveExamSchedules: (input: {
    schedules: Array<{
      existingExamId?: string;
      replaceExisting?: boolean;
      revisionNote?: string;
      title?: string;
      course: string;
      batch: string;
      semester: number;
      academicYear?: string;
      examSession?: string;
      examTime?: string;
      regulationWef?: string;
      timetableDate?: string;
      firstExamDate?: string;
      lastExamDate: string;
      resultDeclarationDate?: string;
      papers?: ExamPaperSlot[];
      notes?: string;
    }>;
    sourceFile?: { fileName: string; mimeType: string; dataBase64: string } | null;
  }) => Promise<ExamScheduleRecord[]>;
  syncExamsFromStoredResults: () => Promise<{ linkedCount: number }>;
  updateExamSchedule: (
    examId: string,
    patch: Partial<{
      title: string;
      course: string;
      batch: string;
      semester: number;
      academicYear: string;
      examSession: string;
      examTime: string;
      regulationWef: string;
      firstExamDate: string;
      lastExamDate: string;
      resultDeclarationDate: string;
      papers: ExamPaperSlot[];
      notes: string;
    }>,
  ) => Promise<ExamScheduleRecord>;
  deleteExamSchedule: (examId: string) => Promise<void>;
  fetchExamTimetableFile: (examId: string) => Promise<{ blob: Blob; mimeType: string; fileName: string }>;
  examNotifications: ExamNotificationRecord[];
  deletedExamNotifications: ExamNotificationRecord[];
  batchSemesterProgress: BatchSemesterProgressRecord[];
  paperCatalog: PaperCatalogRecord[];
  refreshExamNotifications: () => Promise<void>;
  refreshDeletedExamNotifications: () => Promise<void>;
  refreshBatchSemesterProgress: () => Promise<BatchSemesterProgressRecord[]>;
  updateBatchSemesterProgress: (
    id: string,
    input: {
      currentSemester: number;
      additionalSemesters?: number[];
      confirmed?: boolean;
      reason?: string;
    },
  ) => Promise<BatchSemesterProgressRecord>;
  confirmAllBatchSemesters: (reason?: string) => Promise<number>;
  refreshPaperCatalog: () => Promise<void>;
  updatePaperCatalogItem: (
    id: string,
    patch: { paperName?: string; reason?: string },
  ) => Promise<PaperCatalogRecord>;
  parseNotificationPdf: (input: {
    fileName: string;
    mimeType: string;
    dataBase64: string;
    useLlm?: boolean;
  }) => Promise<NotificationPdfParseResult>;
  previewExamNotification: (input: {
    semestersByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
    extraSupplementaryByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
    lastChanceRules?: LastChanceRule[];
    sessionLabel?: string;
    examStartDate?: string;
  }) => Promise<ExamNotificationPreviewResponse>;
  createExamNotification: (input: {
    reference?: string;
    title: string;
    sessionLabel?: string;
    semestersByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
    extraSupplementaryByProgramme?: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
    optionalPapersByTarget?: Record<string, string>;
    confirmOptionalPapers?: boolean;
    maxArrearYears?: number;
    maxArrearAttempts?: number;
    applyFrom?: string;
    startDate?: string;
    lastDateNoFine?: string;
    lastDateWithFine?: string;
    examStartDate?: string;
    status?: ExamNotificationStatus;
    sourceFile?: { fileName: string; mimeType: string; dataBase64: string } | null;
    extractedText?: string;
    confirmAutoDetectedSemesters?: boolean;
    universityFeeSchedule?: UniversityFeeSchedule | null;
    lastChanceRules?: LastChanceRule[];
    feeSchedule?: {
      regularFeePerSemester: number;
      supplementaryTier1Fee: number;
      supplementaryTier2Fee: number;
      supplementaryTier3PlusFee: number;
      supplementarySeminarFlatFee: number;
      improvementFee?: number | null;
      otherFees?: ExamOtherFeeItem[];
      lateFeeTiers?: ExamLateFeeTier[];
    };
  }) => Promise<ExamNotificationRecord>;
  updateExamNotification: (
    id: string,
    input: Partial<{
      reference: string;
      title: string;
      sessionLabel: string;
      semestersByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
      extraSupplementaryByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
      optionalPapersByTarget: Record<string, string>;
      confirmOptionalPapers: boolean;
      confirmVoidAcknowledgements: boolean;
      reissueAfterVoid: boolean;
      reason: string;
      maxArrearYears: number;
      maxArrearAttempts: number;
      applyFrom: string;
      startDate: string;
      lastDateNoFine: string;
      lastDateWithFine: string;
      examStartDate: string;
      sourceFile: { fileName: string; mimeType: string; dataBase64: string } | null;
      clearAttachment: boolean;
      extractedText: string;
      universityFeeSchedule: UniversityFeeSchedule | null;
      lastChanceRules: LastChanceRule[];
    }>,
  ) => Promise<ExamNotificationRecord>;
  updateNotificationOptionalPapers: (
    id: string,
    input: {
      optionalPapersByTarget: Record<string, string>;
      confirmOptionalPapers?: boolean;
      confirmVoidAcknowledgements?: boolean;
      reissueAfterVoid?: boolean;
      reason?: string;
    },
  ) => Promise<
    | ({
        ok: true;
        notification: ExamNotificationRecord;
        voidedCount: number;
        reissuedCount: number;
      } & ExamNotificationCandidatesResponse)
    | {
        ok: false;
        requiresVoidAndReissue: true;
        affectedCount: number;
        affectedStudents: Array<{ studentId: string; rollNo: string; acknowledgementNo: string }>;
        error: string;
      }
  >;
  previewReconcileNotification: (notificationId: string) => Promise<ReconcilePreviewResult>;
  reconcileNotificationPayments: (
    notificationId: string,
    reason?: string,
  ) => Promise<
    ExamNotificationCandidatesResponse & {
      batchId?: string | null;
      preview?: ReconcilePreviewResult;
    }
  >;
  previewReconcileAllOpen: () => Promise<
    ReconcilePreviewResult & { byNotification: ReconcilePreviewResult[] }
  >;
  reconcileAllOpenNotifications: (
    reason?: string,
  ) => Promise<{
    batchIds: string[];
    results: Array<{ notificationId: string; notificationTitle: string; batchId: string | null }>;
    preview: ReconcilePreviewResult & { byNotification: ReconcilePreviewResult[] };
  }>;
  recalculateCandidateAllocations: (
    notificationId: string,
    studentId: string,
  ) => Promise<ExamNotificationCandidatesResponse>;
  confirmExamFeeAllocation: (
    allocationId: string,
    reason?: string,
  ) => Promise<{ allocation: Record<string, unknown> } & ExamNotificationCandidatesResponse>;
  changeAllocationSemester: (
    allocationId: string,
    targetRegistrationId: string,
    reason?: string,
  ) => Promise<{ allocation: Record<string, unknown> } & ExamNotificationCandidatesResponse>;
  applyCrossTypeSurplusSuggestion: (
    notificationId: string,
    studentId: string,
    input: { sourceFeeId: string; targetRegistrationId: string; amount?: number; reason?: string },
  ) => Promise<
    {
      allocation: Record<string, unknown>;
      registrationStatus: string;
      feePaid: number;
    } & ExamNotificationCandidatesResponse
  >;
  undoReconcileBatch: (
    batchId: string,
    reason?: string,
  ) => Promise<{ batchId: string; notificationId: string; restoredCount: number }>;
  fetchFeeAllocationTargets: (params: {
    studentId?: string;
    rollNo?: string;
  }) => Promise<FeeAllocationTargetOption[]>;
  attachExamFeeAllocation: (input: {
    examFeeId: string;
    registrationId: string;
    amount?: number;
    reason: string;
    confirmClosedAdjustment?: boolean;
  }) => Promise<{ feePaid: number; registrationStatus: string }>;
  moveExamFeeAllocation: (
    allocationId: string,
    input: {
      targetRegistrationId: string;
      reason: string;
      confirmClosedAdjustment?: boolean;
    },
  ) => Promise<void>;
  unlinkExamFeeAllocation: (
    allocationId: string,
    input: {
      reason: string;
      confirmClosedAdjustment?: boolean;
    },
  ) => Promise<void>;
  previewReadyAcknowledgements: (notificationId: string) => Promise<ReadyAckPreviewResult>;
  issueReadyAcknowledgements: (
    notificationId: string,
    input: { studentIds?: string[]; confirm: boolean; reason?: string },
  ) => Promise<
    {
      issuedCount: number;
      issuedAcknowledgements: ExamAcknowledgementRecord[];
    } & ExamNotificationCandidatesResponse
  >;
  issueExamAcknowledgement: (
    notificationId: string,
    input: { studentId: string; partial?: boolean; reason?: string; replacesAckId?: string },
  ) => Promise<{ acknowledgement: ExamAcknowledgementRecord } & ExamNotificationCandidatesResponse>;
  voidExamAcknowledgement: (
    notificationId: string,
    ackId: string,
    input: { reason: string; reissue?: boolean },
  ) => Promise<
    {
      voided: ExamAcknowledgementRecord;
      reissued: ExamAcknowledgementRecord | null;
    } & ExamNotificationCandidatesResponse
  >;
  reissueAckWithRegNo: (
    notificationId: string,
    ackId: string,
    reason: string,
  ) => Promise<
    {
      voided: ExamAcknowledgementRecord;
      reissued: ExamAcknowledgementRecord;
    } & ExamNotificationCandidatesResponse
  >;
  fetchNotificationDdReport: (notificationId: string) => Promise<NotificationDdReport>;
  hideDraftAcknowledgement: (
    notificationId: string,
    ackId: string,
    input: { reason: string; includeHidden?: boolean },
  ) => Promise<ExamNotificationCandidatesResponse>;
  previewNotificationDelete: (id: string) => Promise<NotificationDeletePreview>;
  softDeleteExamNotification: (
    id: string,
    input: { confirmText?: string; reason?: string },
  ) => Promise<{ voidedAcknowledgements: number; unlinkedPayments: number }>;
  restoreExamNotification: (id: string, reason?: string) => Promise<ExamNotificationRecord>;
  updateExamNotificationStatus: (
    id: string,
    status: ExamNotificationStatus,
    reason?: string,
  ) => Promise<{
    notification: ExamNotificationRecord;
    advanceCandidates: BatchAdvanceCandidate[];
  }>;
  fetchNotificationAdvanceCandidates: (notificationId: string) => Promise<BatchAdvanceCandidate[]>;
  confirmAdvanceBatches: (
    notificationId: string,
    input: { batchIds: string[]; reason?: string },
  ) => Promise<{
    notification: ExamNotificationRecord;
    advancedCount: number;
  }>;
  saveNotificationFeeSchedule: (
    notificationId: string,
    input: {
      regularFeePerSemester: number;
      supplementaryTier1Fee: number;
      supplementaryTier2Fee: number;
      supplementaryTier3PlusFee: number;
      supplementarySeminarFlatFee: number;
      improvementFee?: number | null;
      otherFees?: ExamOtherFeeItem[];
      lateFeeTiers?: ExamLateFeeTier[];
    },
  ) => Promise<ExamNotificationRecord>;
  fetchNotificationFile: (notificationId: string) => Promise<{ blob: Blob; mimeType: string; fileName: string }>;
  getCachedNotificationCandidates: (
    notificationId: string,
    options?: { includeHidden?: boolean },
  ) => ExamNotificationCandidatesResponse | null;
  invalidateNotificationCandidatesCache: (notificationId?: string) => void;
  fetchNotificationCandidates: (
    notificationId: string,
    options?: { includeHidden?: boolean; forceRefresh?: boolean },
  ) => Promise<ExamNotificationCandidatesResponse>;
  fetchCandidatePaymentWhy: (
    notificationId: string,
    studentId: string,
  ) => Promise<CandidatePaymentExplanationPayload>;
  fetchPaymentCleanupReport: () => Promise<PaymentCleanupReport | null>;
  dismissPaymentCleanupBanner: () => Promise<PaymentCleanupReport | null>;
  downloadPaymentCleanupCsv: () => Promise<void>;
  saveStudentSupplementarySelection: (
    notificationId: string,
    input: {
      studentId: string;
      selectedPaperCodes: string[];
      untickedReasons?: Record<string, string>;
      reason?: string;
    },
  ) => Promise<ExamNotificationCandidatesResponse | undefined>;
  setStudentSemesterOverride: (
    studentId: string,
    input: { overrideSemester: number; additionalSemesters?: number[]; reason: string },
  ) => Promise<void>;
  clearStudentSemesterOverride: (studentId: string, reason?: string) => Promise<void>;
  setStudentOptionalChoice: (
    studentId: string,
    input: { semester: number; paperCode: string; reason?: string; isException?: boolean },
  ) => Promise<void>;
  addStudentArrearAdjustment: (
    notificationId: string,
    input: {
      studentId: string;
      semester: number;
      paperCode: string;
      paperName?: string;
      action: 'add' | 'remove';
      reason: string;
    },
  ) => Promise<void>;
  deleteStudentArrearAdjustment: (
    notificationId: string,
    adjId: string,
    reason?: string,
  ) => Promise<void>;
  fetchRevaluationExams: () => Promise<RevaluationExamEligibilityItem[]>;
  detectRevaluationFromAknuResults: () => Promise<{
    created: number;
    updated: number;
    notificationIds: string[];
  }>;
  fetchRevaluationDashboard: (
    notificationId: string,
    options?: { includeHidden?: boolean },
  ) => Promise<RevaluationDashboardResponse>;
  saveRevaluationApplication: (
    notificationId: string,
    input: {
      studentId?: string;
      rollNo?: string;
      selectedPapers: Array<{ semester: number; paperCode: string; paperName?: string }>;
      notes?: string;
    },
  ) => Promise<RevaluationApplicationRecord>;
  deleteRevaluationApplication: (
    notificationId: string,
    applicationId: string,
    reason: string,
  ) => Promise<void>;
  reconcileRevaluationPayments: (
    notificationId: string,
  ) => Promise<{ matchedCount: number; allocatedTotal: number }>;
  attachRevaluationPayment: (
    notificationId: string,
    input: {
      applicationId: string;
      examFeeId: string;
      amount?: number;
      reason: string;
    },
  ) => Promise<{ feePaid: number; status: RevaluationApplicationStatus }>;
  unlinkRevaluationPayment: (
    notificationId: string,
    input: {
      allocationId: string;
      reason: string;
    },
  ) => Promise<{ feePaid: number; status: RevaluationApplicationStatus }>;
  issueRevaluationAcknowledgement: (
    notificationId: string,
    input: {
      applicationId: string;
      replacesAckId?: string;
      reason?: string;
    },
  ) => Promise<RevaluationAcknowledgementRecord>;
  voidRevaluationAcknowledgement: (
    notificationId: string,
    ackId: string,
    input: { reason: string; reissue?: boolean },
  ) => Promise<{
    voided: RevaluationAcknowledgementRecord;
    reissued: RevaluationAcknowledgementRecord | null;
  }>;
  hideRevaluationAcknowledgement: (
    notificationId: string,
    ackId: string,
    reason?: string,
  ) => Promise<RevaluationAcknowledgementRecord>;
  fetchLocalLlmStatus: () => Promise<{
    online: boolean;
    baseUrl: string;
    configuredModel: string;
    activeModel: string;
    modelInstalled: boolean;
    installedModels: Array<{
      name: string;
      sizeBytes: number;
      parameterSize: string;
      quantization: string;
      modifiedAt: string;
    }>;
    recommendedModels: Array<{ name: string; sizeLabel: string; note: string }>;
    error: string | null;
    embeddingModel?: string | null;
    dbProfile?: Record<string, unknown>;
    schemaSummary?: Record<string, unknown>;
    ragDocumentCount?: number;
    ragChunkCount?: number;
    webKnowledgeCount?: number;
  }>;
  selectLocalLlmModel: (model: string) => Promise<string>;
  askLocalLlm: (input: {
    mode: 'search' | 'summary' | 'notice';
    prompt?: string;
    noticeType?: string;
    cohortCourse?: string;
    cohortBatch?: string;
    overrideFilters?: Record<string, unknown>;
    allowWebLearning?: boolean;
  }) => Promise<Record<string, unknown>>;
  sendAiChatMessage: (input: {
    conversationId?: string;
    prompt: string;
    attachment?: { fileName: string; mimeType?: string; dataBase64: string } | null;
    overrideFilters?: Record<string, unknown> | null;
  }) => Promise<Record<string, unknown>>;
  fetchAiConversations: () => Promise<Array<Record<string, unknown>>>;
  createAiConversation: (title?: string) => Promise<Record<string, unknown>>;
  fetchAiConversationMessages: (conversationId: string) => Promise<{
    conversation: Record<string, unknown>;
    messages: Array<Record<string, unknown>>;
  }>;
  deleteAiConversation: (conversationId: string) => Promise<void>;
  submitAiMessageFeedback: (input: {
    messageId: string;
    rating: -1 | 0 | 1;
    note?: string;
    approveAsMemory?: boolean;
  }) => Promise<Record<string, unknown>>;
  fetchAiRagDocuments: () => Promise<Array<Record<string, unknown>>>;
  indexAiRagDocument: (input: {
    title?: string;
    docType?: string;
    sourceName?: string;
    contentText?: string;
    fileName?: string;
    mimeType?: string;
    dataBase64?: string;
  }) => Promise<Record<string, unknown>>;
  deleteAiRagDocument: (id: string) => Promise<void>;
  fetchAiSchema: (refresh?: boolean) => Promise<Record<string, unknown>>;
  fetchLocalLlmMemories: () => Promise<Array<Record<string, unknown>>>;
  saveLocalLlmMemory: (input: {
    kind: 'query_example' | 'term_rule' | 'insight_note';
    questionPattern: string;
    filters: Record<string, unknown>;
    ruleNote?: string;
  }) => Promise<Record<string, unknown>>;
  deleteLocalLlmMemory: (id: string) => Promise<void>;
  fetchLocalLlmKnowledge: () => Promise<Array<Record<string, unknown>>>;
  researchExternalTopic: (input: {
    topic: string;
    sourceUrl?: string;
  }) => Promise<Record<string, unknown>>;
  runAutonomousWebLearning: (maxTopics?: number) => Promise<Record<string, unknown>>;
  deleteLocalLlmKnowledge: (id: string) => Promise<void>;
  fetchDailySummary: (forceRefresh?: boolean) => Promise<DailySummaryReport>;
  fetchAutomationRuns: (limit?: number) => Promise<AutomationRunRecord[]>;
  fetchAutomationRunDetail: (runId: string) => Promise<AutomationRunRecord>;
  runAutomationAutoCheck: () => Promise<{
    linkedFees: number;
    syncedClassifications: number;
    runsCreated: string[];
    summary: DailySummaryReport;
  }>;
  undoAutomationRun: (runId: string, reason?: string) => Promise<{ run: AutomationRunRecord; restoredCount: number }>;
  fetchAutomationSettings: () => Promise<AutomationSettingsPayload>;
  saveAutomationSettings: (payload: {
    prefs?: Partial<AutomationPrefsConfig>;
    scholarshipRules?: Partial<SharedScholarshipRulesConfig>;
  }) => Promise<AutomationSettingsPayload>;
  bulkApplyStudentPatches: (
    updates: Array<{ studentId: string; patch: Partial<StudentRecord> }>,
    reason: string,
  ) => Promise<number>;
  saveManualResults: (input: {
    studentId: string;
    semester: number;
    session: string;
    isRegularSemesterEntry?: boolean;
    papers: {
      id?: string;
      paperCode: string;
      subject: string;
      internalMarks: number;
      externalMarks: number;
      credits: number;
      isAbsent: boolean;
      overrideGrade?: string;
      attemptMode: 'Regular' | 'Supplementary' | 'Revaluation';
      attempts?: number;
    }[];
  }) => Promise<{ savedCount: number; cgpa: number; arrearsCount: number; autoDiscontinued: boolean }>;

  aknuJob: AknuBatchJobStatus | null;
  runAknuSync: (course: string, batch: string, which: string) => Promise<SyncLogRecord>;
  runSelectedAknuSync: (options: {
    regNos: string[];
    regularRegNos: string[];
    expectedSemester?: number;
    labelCourse: string;
    labelBatch: string;
  }) => Promise<SyncLogRecord & { discontinuedCount: number }>;
  cancelAknuSync: () => Promise<void>;
  fetchSingleStudentFromAknu: (
    studentId: string,
    options?: { isRegularBatchCheck?: boolean; expectedSemester?: number },
  ) => Promise<{
    papers: number;
    added: number;
    updated: number;
    kept: number;
    partial: boolean;
    note: string;
  }>;
  lookupAknuLive: (regNo: string, includeAll: boolean) => Promise<AknuLookupResponse>;
  saveAknuLookupToRecords: (
    regNo: string,
    parsed: { rows: AknuIncomingRow[]; name: string; partial: boolean; note: string },
    options?: { isRegularBatchCheck?: boolean; expectedSemester?: number },
  ) => Promise<{ studentId: string; added: number; updated: number; kept: number }>;

  toast: string | null;
  showToast: (msg: string) => void;
}

const RecordsContext = createContext<RecordsContextValue | null>(null);

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || `rec_${Date.now()}`;
}

function truncateStr(val: unknown, max: number): string {
  return String(val ?? '').trim().slice(0, max);
}

function parseDobMonthDay(dob: string): { dobMonth?: number; dobDay?: number } {
  const clean = String(dob || '').trim();
  if (!clean) return {};
  const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const textMatch = /(\d{1,2})[\s\-/.]+([a-z]{3,9})/i.exec(clean);
  if (textMatch) {
    const mIdx = monthNames.indexOf(textMatch[2].toLowerCase().slice(0, 3));
    if (mIdx >= 0) {
      return { dobMonth: mIdx + 1, dobDay: Number(textMatch[1]) || undefined };
    }
  }
  const isoMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(clean);
  if (isoMatch) {
    return { dobMonth: Number(isoMatch[2]) || undefined, dobDay: Number(isoMatch[3]) || undefined };
  }
  const dmyMatch = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/.exec(clean);
  if (dmyMatch) {
    return { dobMonth: Number(dmyMatch[2]) || undefined, dobDay: Number(dmyMatch[1]) || undefined };
  }
  return {};
}

function buildStudentRecordDefaults(params: {
  id: string;
  ownerId?: string;
  regNo: string;
  fullName: string;
  course: string;
  batch?: string;
  lastSynced: string;
  overrides?: Partial<StudentRecord>;
}): StudentRecord {
  const decoded = decodeRegNo(params.regNo);
  const course = normProgramme(params.course, params.regNo);
  const batch = params.batch?.trim() || decoded.batchLabel || defaultBatchForCourse(course);
  const cKey = courseKeyOf(course, params.regNo);
  const ov = params.overrides || {};
  const cgpa = Number(ov.cgpa) || 0;
  const arrearsCount = Number(ov.arrearsCount) || 0;
  const semestersEntered = Number(ov.semestersEntered) || 0;
  const dob = (ov.dob || '').trim();
  const parsedDob = parseDobMonthDay(dob);
  const admissionYear = decoded.batchYear || String(new Date().getFullYear());

  const doorNo = ov.doorNo?.trim() || '';
  const street = ov.street?.trim() || '';
  const areaLocation = ov.areaLocation?.trim() || '';
  const villageTown = ov.villageTown?.trim() || '';
  const mandal = ov.mandal?.trim() || '';
  const composedDoorStreet = [doorNo, street].filter(Boolean).join(', ');
  const composedAreaMandal = [areaLocation, villageTown, mandal].filter(Boolean).join(', ');

  const interBoardName = ov.interBoardName?.trim() || '';
  const interOtherBoardName = ov.interOtherBoardName?.trim() || '';
  const interPassedYearMonth = ov.interPassedYearMonth?.trim() || '';
  const interBoardEffective =
    interOtherBoardName && (!interBoardName || /^other$/i.test(interBoardName))
      ? interOtherBoardName
      : [interBoardName, interOtherBoardName].filter(Boolean).join(' / ');
  const composedInterBoardYear = [interBoardEffective, interPassedYearMonth].filter(Boolean).join(' · ');

  const sscBoardName = ov.sscBoardName?.trim() || '';
  const sscOtherBoardName = ov.sscOtherBoardName?.trim() || '';
  const sscPassedYearMonth = ov.sscPassedYearMonth?.trim() || '';
  const sscBoardEffective =
    sscOtherBoardName && (!sscBoardName || /^other$/i.test(sscBoardName))
      ? sscOtherBoardName
      : [sscBoardName, sscOtherBoardName].filter(Boolean).join(' / ');
  const composedSscBoardYear = [sscBoardEffective, sscPassedYearMonth].filter(Boolean).join(' · ');

  const formEmail = (ov.formEmail || '').trim().toLowerCase();
  const email = (ov.email || formEmail || '').trim().toLowerCase();
  const alternateMobile = ov.alternateMobile ? cleanPhone(ov.alternateMobile) : '';
  const parentMobile = ov.parentMobile ? cleanPhone(ov.parentMobile) : alternateMobile;

  // Derive approximate age from DOB if not explicitly stored
  let computedAge = Number(ov.age) || 0;
  if (!computedAge && dob) {
    const yearMatch = /\b(19|20)\d{2}\b/.exec(dob);
    if (yearMatch) {
      const birthYear = Number(yearMatch[0]);
      const diff = new Date().getFullYear() - birthYear;
      if (diff >= 15 && diff <= 80) computedAge = diff;
    }
  }

  const record: StudentRecord = {
    id: params.id,
    ownerId: ov.ownerId ?? params.ownerId,
    regNo: params.regNo,
    regNoPending: !params.regNo,
    admissionNo: ov.admissionNo?.trim() || (params.regNo ? `RGIL/${admissionYear}/${params.regNo.slice(-3)}` : ''),
    fullName: params.fullName,
    course,
    batch,
    status: ov.status || 'Provisional',
    cgpa,
    percentage: ov.percentage ?? (cgpa > 0 ? Number((cgpa * 10).toFixed(2)) : 0),
    studentClass: ov.studentClass || classifyStudentClass(cKey, cgpa, arrearsCount, semestersEntered),
    semestersEntered,
    totalSemesters: ov.totalSemesters || totalSemestersForCourse(course),
    arrearsCount,
    discontinuedReason: ov.discontinuedReason || '',
    discontinuedSemester: ov.discontinuedSemester || 0,
    breakOfStudyAvailed: Boolean(ov.breakOfStudyAvailed),
    statusManuallyEdited: Boolean(ov.statusManuallyEdited),
    originalBatch: ov.originalBatch || '',
    readmissionOrderId: ov.readmissionOrderId || '',
    readmissionOrderNo: ov.readmissionOrderNo || '',
    readmissionDate: ov.readmissionDate || '',
    readmittedAcademicYear: ov.readmittedAcademicYear || '',
    readmittedSemester: ov.readmittedSemester || 0,
    breakOfStudyYears: ov.breakOfStudyYears || '',
    readmissionRemarks: ov.readmissionRemarks || '',
    transferStatus: ov.transferStatus || '',
    transferCollege: ov.transferCollege || '',
    lawcetHallTicket: ov.lawcetHallTicket?.trim() || '',
    lawcetRank: Number(ov.lawcetRank) || 0,
    admissionCategory: ov.admissionCategory ? cleanAdmissionCategory(ov.admissionCategory) : '',
    specialCategory: ov.specialCategory?.trim() || '',
    scholarship: ov.scholarship?.trim() || '',
    allotmentOrderUrl: ov.allotmentOrderUrl?.trim() || '',
    passportPhotoUrl: ov.passportPhotoUrl?.trim() || '',
    formEmail,
    gender: ov.gender?.trim() || '',
    dob,
    dobMonth: ov.dobMonth ?? parsedDob.dobMonth,
    dobDay: ov.dobDay ?? parsedDob.dobDay,
    age: computedAge,
    bloodGroup: ov.bloodGroup ? bloodCanon(ov.bloodGroup) : '',
    caste: ov.caste?.trim() || '',
    subCaste: ov.subCaste?.trim() || '',
    aadhaarMasked: ov.aadhaarMasked?.trim() || '',
    aadhaarName: ov.aadhaarName?.trim() || '',
    identificationMarks: ov.identificationMarks?.trim() || '',
    apaarId: ov.apaarId?.trim() || '',
    fatherName: ov.fatherName?.trim() || '',
    motherName: ov.motherName?.trim() || '',
    parentMobile,
    alternateMobile,
    occupation: ov.occupation?.trim() || '',
    doorNo,
    street,
    areaLocation,
    villageTown,
    mandal,
    doorStreet: ov.doorStreet?.trim() || composedDoorStreet,
    areaMandal: ov.areaMandal?.trim() || composedAreaMandal,
    district: ov.district ? cleanDistrict(ov.district) : '',
    state: ov.state ? cleanState(ov.state) : 'Andhra Pradesh',
    pinCode: ov.pinCode?.trim() || '',
    mobile: ov.mobile ? cleanPhone(ov.mobile) : '',
    email,
    degreeCourseName: ov.degreeCourseName?.trim() || '',
    degreeBranch: ov.degreeBranch?.trim() || '',
    degreeHallTicket: ov.degreeHallTicket?.trim() || '',
    degreeCgpaPercentage: ov.degreeCgpaPercentage?.trim() || '',
    degreePassedYearMonth: ov.degreePassedYearMonth?.trim() || '',
    degreeCollegeName: ov.degreeCollegeName?.trim() || '',
    degreeUniversity: ov.degreeUniversity?.trim() || '',
    interBoardName,
    interOtherBoardName,
    interHallTicket: ov.interHallTicket?.trim() || '',
    interPassedYearMonth,
    interInstitution: ov.interInstitution?.trim() || '',
    interBoardYear: ov.interBoardYear?.trim() || composedInterBoardYear,
    interGroup: ov.interGroup?.trim() || '',
    interMarks: ov.interMarks?.trim() || '',
    interPercentage: ov.interPercentage?.trim() || '',
    sscBoardName,
    sscOtherBoardName,
    sscPassedYearMonth,
    sscSchool: ov.sscSchool?.trim() || '',
    sscBoardYear: ov.sscBoardYear?.trim() || composedSscBoardYear,
    sscMedium: ov.sscMedium?.trim() || '',
    sscHallTicket: ov.sscHallTicket?.trim() || '',
    sscGpa: ov.sscGpa?.trim() || '',
    flaggedIssue: '',
    lastSynced: params.lastSynced,
    deleted: false,
  };
  record.flaggedIssue = deriveIssue(record);
  return record;
}

function deriveIssue(s: StudentRecord): IssueType {
  if (!s.aadhaarMasked || !s.aadhaarMasked.trim()) return 'Missing Aadhaar';
  if (!s.mobile || !s.mobile.trim()) return 'Missing mobile';
  if (!s.dob || !s.dob.trim()) return 'Missing DOB';
  if (s.district === 'Kakinada Urban' || s.district === 'E.G. Dist') return 'District variant';
  return '';
}

export const RecordsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // Session persists across refreshes via server-managed HttpOnly cookie; optional Bearer token kept strictly in JS memory
  const tokenRef = useRef<string | null>(null);
  const hasSessionRef = useRef<boolean>(false);

  const [user, setUser] = useState<AuthUser | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [needsInitialSetup, setNeedsInitialSetup] = useState(false);
  const [isLoadingRecords, setIsLoadingRecords] = useState(false);

  const [staffUsers, setStaffUsers] = useState<AuthUser[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogRecord[]>([]);

  const [students, setStudents] = useState<StudentRecord[]>([]);
  const [results, setResults] = useState<PaperResultRecord[]>([]);
  const [syncLogs, setSyncLogs] = useState<SyncLogRecord[]>([]);
  const [savedReadmissionOrders, setSavedReadmissionOrders] = useState<SavedReadmissionOrder[]>([]);
  const [examSchedules, setExamSchedules] = useState<ExamScheduleRecord[]>([]);
  const [examNotifications, setExamNotifications] = useState<ExamNotificationRecord[]>([]);
  const [deletedExamNotifications, setDeletedExamNotifications] = useState<ExamNotificationRecord[]>([]);
  const [batchSemesterProgress, setBatchSemesterProgress] = useState<BatchSemesterProgressRecord[]>([]);
  const [paperCatalog, setPaperCatalog] = useState<PaperCatalogRecord[]>([]);
  const [examFees, setExamFees] = useState<ExamFeeRecord[]>([]);
  const [examFeesLastSynced, setExamFeesLastSynced] = useState<string | null>(null);
  const [examFeesError, setExamFeesError] = useState<string | null>(null);
  const [liveSyncStatus, setLiveSyncStatus] = useState<LiveSyncConnectionStatus>('offline');
  const [liveLastSyncedAt, setLiveLastSyncedAt] = useState<string | null>(null);
  const [liveEventSeq, setLiveEventSeq] = useState<number>(0);
  const [lastLiveEvent, setLastLiveEvent] = useState<ExamLiveEventMessage | null>(null);
  const [examFeeDiagnostics, setExamFeeDiagnostics] = useState<ExamFeePushDiagnostics | null>(null);
  const hadLiveErrorRef = useRef<boolean>(false);
  const liveSyncStatusRef = useRef<LiveSyncConnectionStatus>('offline');
  liveSyncStatusRef.current = liveSyncStatus;
  const [aknuJob, setAknuJob] = useState<AknuBatchJobStatus | null>(null);
  const candidatesCacheRef = useRef<Map<string, ExamNotificationCandidatesResponse>>(new Map());
  const candidatesInFlightRef = useRef<Map<string, Promise<ExamNotificationCandidatesResponse>>>(
    new Map(),
  );

  const navControllerRef = useRef<NavigationController | null>(null);
  if (!navControllerRef.current) {
    navControllerRef.current = new NavigationController(getBrowserAdapter());
  }
  const initialNavRef = useRef<{ route: ParsedAppRoute; historyState: RgilHistoryState } | null>(
    null,
  );
  if (!initialNavRef.current) {
    initialNavRef.current = navControllerRef.current.initializeFromLocation();
  }

  const [currentRoute, setCurrentRoute] = useState<ParsedAppRoute>(initialNavRef.current.route);
  const [historyState, setHistoryState] = useState<RgilHistoryState | null>(
    initialNavRef.current.historyState,
  );
  const [navigationNonce, setNavigationNonce] = useState<number>(1);
  const currentRouteRef = useRef<ParsedAppRoute>(currentRoute);
  currentRouteRef.current = currentRoute;

  const currentPage: NavPage = currentRoute.page;
  const selectedStudentId: string = currentRoute.studentId;
  const studentPreset: StudentFilterPreset = useMemo(() => {
    if (currentRoute.routeKey !== 'students') return {};
    const q = currentRoute.query;
    const birthMonthNum = q.birthMonth ? Number(q.birthMonth) : undefined;
    return {
      course: q.course || undefined,
      batch: q.batch || undefined,
      status: q.status || undefined,
      birthMonth:
        birthMonthNum && Number.isInteger(birthMonthNum) && birthMonthNum >= 1 && birthMonthNum <= 12
          ? birthMonthNum
          : undefined,
      search: q.q || undefined,
    };
  }, [currentRoute]);

  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  // Listen to browser Back/Forward (`popstate`) and manual URL hash edits (`hashchange`)
  useEffect(() => {
    const controller = navControllerRef.current!;
    const onPopState = () => {
      const { route, historyState: nextHist } = controller.handlePopState();
      setCurrentRoute(route);
      setHistoryState(nextHist);
      setNavigationNonce((n) => n + 1);
    };
    const onHashChange = () => {
      const raw = typeof window !== 'undefined' ? window.location.hash || '' : '';
      const parsed = parseHashUrl(raw);
      if (parsed.rawHash !== currentRouteRef.current.rawHash) {
        const res = controller.initializeFromLocation();
        setCurrentRoute(res.route);
        setHistoryState(res.historyState);
        setNavigationNonce((n) => n + 1);
      }
    };
    window.addEventListener('popstate', onPopState);
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('hashchange', onHashChange);
    };
  }, []);

  const navigate = useCallback((page: NavPage, options?: NavigateOptions) => {
    const controller = navControllerRef.current!;
    const { route, historyState: nextHist } = controller.navigate(page, options);
    setCurrentRoute(route);
    setHistoryState(nextHist);
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  }, []);

  const updateRouteQuery = useCallback(
    (
      query: Record<string, string | number | boolean | null | undefined>,
      options?: {
        push?: boolean;
        highlightId?: string;
        openGroups?: string[];
        persistToSession?: boolean;
      },
    ): ParsedAppRoute => {
      const controller = navControllerRef.current!;
      const nextRoute = controller.updateCurrentQuery(query, options);
      const nextHist = extractRgilHistoryState(getBrowserAdapter().getHistoryState());
      setCurrentRoute(nextRoute);
      setHistoryState(nextHist);
      return nextRoute;
    },
    [],
  );

  const snapshotListState = useCallback(
    (patch: { scrollY?: number; highlightId?: string; openGroups?: string[] }) => {
      navControllerRef.current?.snapshotCurrentState(patch);
      const nextHist = extractRgilHistoryState(getBrowserAdapter().getHistoryState());
      if (nextHist) setHistoryState(nextHist);
    },
    [],
  );

  const consumeRowHighlight = useCallback(() => {
    const adapter = getBrowserAdapter();
    const existing = extractRgilHistoryState(adapter.getHistoryState());
    if (!existing || !existing.highlightId) return;
    const cleaned: RgilHistoryState = {
      ...existing,
      highlightId: undefined,
    };
    adapter.replaceState(cleaned, existing.hash);
    setHistoryState(cleaned);
  }, []);

  const goBack = useCallback((fallbackRouteKey: RouteKey = 'students') => {
    const controller = navControllerRef.current!;
    const res = controller.goBack(fallbackRouteKey);
    if (!res.usedHistoryBack && res.route) {
      setCurrentRoute(res.route);
      setHistoryState(res.historyState ?? null);
      setNavigationNonce((n) => n + 1);
    }
  }, []);

  const resetRouteFilters = useCallback(
    (
      routeKey: RouteKey,
      defaultsQuery?: Record<string, string | number | boolean | null | undefined>,
    ) => {
      clearRouteFiltersFromSession(routeKey, getBrowserAdapter());
      const controller = navControllerRef.current!;
      const nextRoute = controller.updateCurrentQuery(defaultsQuery || {}, {
        persistToSession: false,
      });
      const nextHist = extractRgilHistoryState(getBrowserAdapter().getHistoryState());
      setCurrentRoute(nextRoute);
      setHistoryState(nextHist);
    },
    [],
  );

  const clearClientSession = useCallback(() => {
    tokenRef.current = null;
    hasSessionRef.current = false;
    setIsLoadingRecords(false);
    setUser(null);
    setStaffUsers([]);
    setAuditLogs([]);
    setStudents([]);
    setResults([]);
    setSyncLogs([]);
    setSavedReadmissionOrders([]);
    setExamSchedules([]);
    setExamNotifications([]);
    setDeletedExamNotifications([]);
    setBatchSemesterProgress([]);
    setPaperCatalog([]);
    setExamFees([]);
    setExamFeesLastSynced(null);
    setExamFeesError(null);
    setLiveSyncStatus('offline');
    setLiveLastSyncedAt(null);
    setLiveEventSeq(0);
    setLastLiveEvent(null);
    setExamFeeDiagnostics(null);
    hadLiveErrorRef.current = false;
    setAknuJob(null);
    candidatesCacheRef.current.clear();
    candidatesInFlightRef.current.clear();
    // Preserve deep-linked URL/route across session expiry & re-login
  }, []);

  const apiFetch = useCallback(
    async <T = Record<string, unknown>>(url: string, init?: RequestInit): Promise<T> => {
      const token = tokenRef.current;
      const res = await fetch(url, {
        credentials: 'same-origin',
        ...init,
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'RGIL-Portal',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(init?.headers || {}),
        },
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & T;
      if (res.status === 401 && (token || hasSessionRef.current)) {
        clearClientSession();
        throw new Error(json.error || 'Session expired. Please sign in again.');
      }
      if (!res.ok || json.ok === false) {
        throw new Error(json.error || `Request failed (HTTP ${res.status})`);
      }
      return json;
    },
    [clearClientSession],
  );

  const loadWorkspaceData = useCallback(
    async (authedUser: AuthUser) => {
      setIsLoadingRecords(true);
      try {
        const recordsPromise = apiFetch<{
          students: StudentRecord[];
          results: PaperResultRecord[];
          syncLogs: SyncLogRecord[];
        }>('/api/records');

        const ordersPromise = apiFetch<{ orders: SavedReadmissionOrder[] }>('/api/readmissions/orders')
          .then((resp) => {
            setSavedReadmissionOrders(resp.orders || []);
          })
          .catch(() => {
            setSavedReadmissionOrders([]);
          });

        const examsPromise = apiFetch<{ exams: ExamScheduleRecord[] }>('/api/exams')
          .then((resp) => {
            setExamSchedules(resp.exams || []);
          })
          .catch(() => {
            setExamSchedules([]);
          });

        const examFeesPromise = apiFetch<{ items: ExamFeeRecord[]; lastSynced?: string | null }>('/api/exam-fees')
          .then((resp) => {
            setExamFees(resp.items || []);
            setExamFeesLastSynced(resp.lastSynced ?? null);
            setExamFeesError(null);
          })
          .catch((err) => {
            setExamFees([]);
            setExamFeesLastSynced(null);
            setExamFeesError(err instanceof Error ? err.message : 'Unable to load exam fee records.');
          });

        const examNotificationsPromise = apiFetch<{ notifications: ExamNotificationRecord[] }>(
          '/api/exam-notifications',
        )
          .then((resp) => {
            setExamNotifications(resp.notifications || []);
          })
          .catch(() => {
            setExamNotifications([]);
          });

        const paperCatalogPromise = apiFetch<{ catalog: PaperCatalogRecord[] }>('/api/paper-catalog')
          .then((resp) => {
            setPaperCatalog(resp.catalog || []);
          })
          .catch(() => {
            setPaperCatalog([]);
          });

        const batchSemesterPromise = apiFetch<{ batchSemesters: BatchSemesterProgressRecord[] }>(
          '/api/batch-semesters',
        )
          .then((resp) => {
            setBatchSemesterProgress(resp.batchSemesters || []);
          })
          .catch(() => {
            setBatchSemesterProgress([]);
          });

        const staffPromise =
          authedUser.role === 'super_admin'
            ? apiFetch<{ users: AuthUser[] }>('/api/admin/users')
                .then((resp) => {
                  setStaffUsers(resp.users || []);
                })
                .catch(() => {
                  setStaffUsers([]);
                })
            : Promise.resolve();

        const data = await recordsPromise;
        setStudents(data.students || []);
        setResults(data.results || []);
        setSyncLogs(data.syncLogs || []);
        setIsLoadingRecords(false);

        await Promise.allSettled([
          ordersPromise,
          examsPromise,
          examFeesPromise,
          examNotificationsPromise,
          paperCatalogPromise,
          batchSemesterPromise,
          staffPromise,
        ]);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Unable to load records from server.');
      } finally {
        setIsLoadingRecords(false);
      }
    },
    [apiFetch, showToast],
  );

  // Check if Super Admin has been initialized and restore active HttpOnly cookie session on page refresh
  useEffect(() => {
    let cancelled = false;
    async function checkStatusAndRestoreSession() {
      try {
        const res = await fetch('/api/auth/status', {
          credentials: 'same-origin',
          headers: { 'X-Requested-With': 'RGIL-Portal' },
        });
        const json = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          initialized?: boolean;
        };
        if (cancelled) return;
        const needsSetup = json.initialized === false;
        setNeedsInitialSetup(needsSetup);

        if (!needsSetup) {
          const meRes = await fetch('/api/auth/me', {
            credentials: 'same-origin',
            headers: { 'X-Requested-With': 'RGIL-Portal' },
          });
          if (!cancelled && meRes.ok) {
            const meJson = (await meRes.json().catch(() => ({}))) as {
              ok?: boolean;
              user?: AuthUser;
            };
            if (meJson.ok && meJson.user) {
              hasSessionRef.current = true;
              setIsLoadingRecords(true);
              setUser(meJson.user);
              setAuthReady(true);
              await loadWorkspaceData(meJson.user);
              return;
            }
          }
        }
      } catch {
        if (!cancelled) setNeedsInitialSetup(false);
      } finally {
        if (!cancelled) setAuthReady(true);
      }
    }
    void checkStatusAndRestoreSession();
    return () => {
      cancelled = true;
    };
  }, [loadWorkspaceData]);

  // Subscribe to zero-PII SSE exam live-events with automatic visible-tab 3s polling fallback
  useEffect(() => {
    if (!user || (!user.permissions?.canView && user.role !== 'super_admin')) {
      setLiveSyncStatus('offline');
      return;
    }
    if (typeof window === 'undefined') return;

    let es: EventSource | null = null;
    if (typeof window.EventSource !== 'undefined') {
      try {
        es = new window.EventSource('/api/exams/live-events', { withCredentials: true });
        es.addEventListener('connected', (evt) => {
          const nowIso = new Date().toISOString();
          setLiveSyncStatus('live');
          setLiveLastSyncedAt(nowIso);
          if (hadLiveErrorRef.current) {
            hadLiveErrorRef.current = false;
            setLiveEventSeq((s) => s + 1);
          } else {
            try {
              const data = JSON.parse((evt as MessageEvent).data || '{}') as { seq?: number };
              if (typeof data.seq === 'number' && data.seq > 0) {
                // Keep initial connection non-intrusive; connected timestamp updated above
              }
            } catch {
              // ignore malformed keepalive
            }
          }
        });
        es.addEventListener('exam_update', (evt) => {
          try {
            const parsed = JSON.parse((evt as MessageEvent).data || '{}') as ExamLiveEventMessage;
            const ts = parsed.timestamp || new Date().toISOString();
            setLiveSyncStatus('live');
            setLiveLastSyncedAt(ts);
            setLastLiveEvent(parsed);
            setLiveEventSeq((s) => s + 1);
          } catch {
            setLiveSyncStatus('live');
            setLiveLastSyncedAt(new Date().toISOString());
            setLiveEventSeq((s) => s + 1);
          }
        });
        es.onerror = () => {
          hadLiveErrorRef.current = true;
          setLiveSyncStatus((prev) => (prev === 'live' ? 'reconnecting' : 'offline'));
        };
      } catch {
        setLiveSyncStatus('offline');
      }
    } else {
      setLiveSyncStatus('offline');
    }

    const triggerFallbackPoll = () => {
      const isVisible =
        typeof document === 'undefined' ? true : document.visibilityState === 'visible';
      if (shouldPollOnFallback({ status: liveSyncStatusRef.current, isVisible })) {
        setLiveLastSyncedAt(new Date().toISOString());
        setLiveEventSeq((s) => s + 1);
      }
    };

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        triggerFallbackPoll();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    const fallbackTimer = window.setInterval(triggerFallbackPoll, 3000);

    return () => {
      window.clearInterval(fallbackTimer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (es) {
        es.close();
      }
    };
  }, [user]);

  const isSuperAdmin = user?.role === 'super_admin';
  const permissions: UserPermissions = useMemo(
    () => (user ? user.permissions : EMPTY_PERMISSIONS),
    [user],
  );

  const hasPermission = useCallback(
    (perm: keyof UserPermissions): boolean => {
      if (!user) return false;
      if (user.role === 'super_admin') return true;
      return Boolean(user.permissions[perm]);
    },
    [user],
  );

  const initializeSuperAdmin = useCallback(
    async (input: { username: string; fullName: string; password: string }) => {
      const resp = await apiFetch<{ token: string; user: AuthUser }>('/api/auth/setup', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      tokenRef.current = resp.token;
      hasSessionRef.current = true;
      setIsLoadingRecords(true);
      setUser(resp.user);
      setNeedsInitialSetup(false);
      showToast(`Super Admin "${resp.user.username}" created and signed in.`);
      await loadWorkspaceData(resp.user);
    },
    [apiFetch, loadWorkspaceData, showToast],
  );

  const signIn = useCallback(
    async (username: string, password: string) => {
      const resp = await apiFetch<{ token: string; user: AuthUser }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: username.trim(), password }),
      });
      tokenRef.current = resp.token;
      hasSessionRef.current = true;
      setIsLoadingRecords(true);
      setUser(resp.user);
      setNeedsInitialSetup(false);
      showToast(`Signed in as ${resp.user.fullName}`);
      await loadWorkspaceData(resp.user);
    },
    [apiFetch, loadWorkspaceData, showToast],
  );

  const signOutUser = useCallback(async () => {
    try {
      if (tokenRef.current || hasSessionRef.current) {
        await apiFetch('/api/auth/logout', { method: 'POST' });
      }
    } catch {
      // Clear local session regardless of network error
    } finally {
      clearClientSession();
      showToast('Signed out');
    }
  }, [apiFetch, clearClientSession, showToast]);

  const changeOwnCredentials = useCallback(
    async (input: {
      currentPassword: string;
      newPassword?: string;
      newUsername?: string;
      newFullName?: string;
    }) => {
      const resp = await apiFetch<{ user: AuthUser }>('/api/auth/change-credentials', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      setUser(resp.user);
      if (resp.user.role === 'super_admin') {
        setStaffUsers((prev) => prev.map((u) => (u.id === resp.user.id ? resp.user : u)));
      }
      showToast('Credentials updated. Other active sessions were signed out.');
    },
    [apiFetch, showToast],
  );

  const refreshStaffUsers = useCallback(async () => {
    if (!isSuperAdmin) return;
    const resp = await apiFetch<{ users: AuthUser[] }>('/api/admin/users');
    setStaffUsers(resp.users || []);
  }, [apiFetch, isSuperAdmin]);

  const refreshAuditLogs = useCallback(async () => {
    if (!isSuperAdmin) return;
    const resp = await apiFetch<{ logs: AuditLogRecord[] }>('/api/admin/audit-logs?limit=150');
    setAuditLogs(resp.logs || []);
  }, [apiFetch, isSuperAdmin]);

  const createStaffUser = useCallback(
    async (input: {
      username: string;
      fullName: string;
      password: string;
      role: UserRole;
      mustChangePassword?: boolean;
      permissions: UserPermissions;
    }) => {
      const resp = await apiFetch<{ user: AuthUser }>('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      setStaffUsers((prev) =>
        [...prev.filter((u) => u.id !== resp.user.id), resp.user].sort(
          (a, b) =>
            (a.role === 'super_admin' ? 0 : 1) - (b.role === 'super_admin' ? 0 : 1) ||
            a.username.localeCompare(b.username),
        ),
      );
      showToast(`Created account "${resp.user.username}"`);
      return resp.user;
    },
    [apiFetch, showToast],
  );

  const updateStaffUser = useCallback(
    async (
      userId: string,
      patch: {
        fullName?: string;
        role?: UserRole;
        isActive?: boolean;
        unlockAccount?: boolean;
        resetPassword?: string;
        mustChangePassword?: boolean;
        permissions?: Partial<UserPermissions>;
      },
    ) => {
      const resp = await apiFetch<{ user: AuthUser }>(`/api/admin/users/${encodeURIComponent(userId)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      setStaffUsers((prev) => prev.map((u) => (u.id === userId ? resp.user : u)));
      if (user && user.id === userId) {
        setUser(resp.user);
      }
      showToast(`Updated access for "${resp.user.username}"`);
    },
    [apiFetch, showToast, user],
  );

  const deleteStaffUser = useCallback(
    async (userId: string) => {
      const target = staffUsers.find((u) => u.id === userId);
      await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}`, {
        method: 'DELETE',
      });
      setStaffUsers((prev) => prev.filter((u) => u.id !== userId));
      showToast(`Deleted user "${target?.username || userId}"`);
    },
    [apiFetch, showToast, staffUsers],
  );

  const revokeStaffSessions = useCallback(
    async (userId: string) => {
      await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/revoke-sessions`, {
        method: 'POST',
      });
      setStaffUsers((prev) =>
        prev.map((u) => (u.id === userId ? { ...u, activeSessions: u.id === user?.id ? 1 : 0 } : u)),
      );
      showToast('Active sessions signed out');
    },
    [apiFetch, showToast, user?.id],
  );

  const activeStudents = useMemo(
    () =>
      students
        .filter((s) => !s.deleted)
        .map((s) => {
          // Always reflect the updated university CGPA classification rules dynamically
          const cKey = courseKeyOf(s.course, s.regNo);
          const nextClass = classifyStudentClass(cKey, s.cgpa, s.arrearsCount, s.semestersEntered);
          if (nextClass === s.studentClass) return s;
          return { ...s, studentClass: nextClass };
        }),
    [students],
  );

  const cohortProgressMap = useMemo(
    () => computeCohortProgressMap(activeStudents, results),
    [activeStudents, results],
  );

  const selectedStudent = useMemo(() => {
    if (!selectedStudentId) return undefined;
    return activeStudents.find((s) => s.id === selectedStudentId || s.regNo === selectedStudentId);
  }, [activeStudents, selectedStudentId]);

  const flaggedStudents = useMemo(
    () => activeStudents.filter((s) => Boolean(s.flaggedIssue)),
    [activeStudents],
  );

  const decemberBirthdays = useMemo(
    () =>
      activeStudents
        .filter((s) => s.dobMonth === 12 || s.dob.toLowerCase().includes('dec'))
        .sort((a, b) => (a.dobDay ?? 99) - (b.dobDay ?? 99)),
    [activeStudents],
  );

  const cohortSummaries = useMemo<CohortSummary[]>(() => {
    const groups = new Map<string, StudentRecord[]>();
    for (const s of activeStudents) {
      const key = `${s.course}::${s.batch}`;
      const list = groups.get(key) || [];
      list.push(s);
      groups.set(key, list);
    }
    return Array.from(groups.entries())
      .map(([key, list]) => {
        const [course, batch] = key.split('::');
        const enrolled = list.length;
        const withArrears = list.filter((s) => s.arrearsCount > 0 || s.status === 'Arrears').length;
        const discontinued = list.filter((s) => s.status === 'Discontinued').length;
        const passedAll = Math.max(0, enrolled - withArrears - discontinued);
        const passRate = enrolled > 0 ? Number(((passedAll / enrolled) * 100).toFixed(1)) : 0;
        const ranked = list.filter((s) => s.cgpa > 0);
        const avgCgpa =
          ranked.length > 0
            ? Number((ranked.reduce((acc, s) => acc + s.cgpa, 0) / ranked.length).toFixed(2))
            : 0;
        const allFinal = enrolled > 0 && list.every((s) => s.status === 'Final');
        return {
          course,
          batch,
          enrolled,
          passedAll,
          withArrears,
          discontinued,
          passRate,
          avgCgpa,
          status: (allFinal ? 'Final' : 'Provisional') as 'Final' | 'Provisional',
        };
      })
      .sort((a, b) => b.batch.localeCompare(a.batch) || a.course.localeCompare(b.course));
  }, [activeStudents]);

  const metrics = useMemo(() => {
    const totalEnrolled = activeStudents.length;
    const discontinuedCount = activeStudents.filter((s) => s.status === 'Discontinued').length;
    const pendingArrears = activeStudents.filter((s) => s.arrearsCount > 0 || s.status === 'Arrears').length;
    const clearedAll = Math.max(0, totalEnrolled - pendingArrears - discontinuedCount);
    const overallPassRate =
      totalEnrolled > 0 ? `${((clearedAll / totalEnrolled) * 100).toFixed(1)}%` : '0.0%';
    const correctionsCount = flaggedStudents.length;

    const totalPapers = results.length;
    const passedPapers = results.filter((r) => r.status === 'Pass').length;
    const failedOrAbsentPapers = totalPapers - passedPapers;
    const paperPassRate = totalPapers > 0 ? `${((passedPapers / totalPapers) * 100).toFixed(1)}%` : '0.0%';

    const rankedStudents = activeStudents.filter((s) => s.cgpa > 0);
    const avgCgpa =
      rankedStudents.length > 0
        ? (rankedStudents.reduce((a, b) => a + b.cgpa, 0) / rankedStudents.length).toFixed(2)
        : '0.00';

    const dataHealthPct =
      totalEnrolled > 0
        ? `${(((totalEnrolled - correctionsCount) / totalEnrolled) * 100).toFixed(1)}%`
        : '100%';

    return {
      totalEnrolled,
      clearedAll,
      pendingArrears,
      overallPassRate,
      correctionsCount,
      totalPapers,
      passedPapers,
      failedOrAbsentPapers,
      paperPassRate,
      avgCgpa,
      rankedStudentsCount: rankedStudents.length,
      dataHealthPct,
      discontinuedCount,
    };
  }, [activeStudents, flaggedStudents.length, results]);

  const refreshExamFeesRef = useRef<() => Promise<void>>(async () => {});

  const addStudent = useCallback(
    async (
      input: Partial<StudentRecord> & {
        regNo?: string;
        fullName: string;
        course: string;
        batch: string;
      },
    ) => {
      if (!hasPermission('canAdd')) {
        const err = new Error('You do not have permission to add students.');
        showToast(err.message);
        throw err;
      }
      const cleanReg = String(input.regNo || '').trim().replace(/\s+/g, '');
      const cleanAdm = String(input.admissionNo || '').trim();
      if (!cleanReg && !cleanAdm) {
        throw new Error('Provide either Register Number or Admission Number.');
      }
      const id = cleanReg ? sanitizeId(cleanReg) : `stu_${makeId()}`;
      const newStudent = buildStudentRecordDefaults({
        id,
        ownerId: user?.id,
        regNo: cleanReg,
        fullName: input.fullName.trim().replace(/\s+/g, ' '),
        course: input.course,
        batch: input.batch,
        lastSynced: 'Added manually · Verified',
        overrides: input,
      });

      const resp = await apiFetch<{ student: StudentRecord; autoLinkedFees?: number }>('/api/students', {
        method: 'POST',
        body: JSON.stringify(newStudent),
      });
      const saved = resp.student || newStudent;
      setStudents((prev) => [saved, ...prev.filter((s) => s.id !== saved.id)]);
      if (Number(resp.autoLinkedFees) > 0) {
        void refreshExamFeesRef.current();
      }
      showToast(
        `Added ${saved.fullName} (${saved.regNo || saved.admissionNo || 'Pending Reg.No'})${Number(resp.autoLinkedFees) > 0 ? ` · Linked ${resp.autoLinkedFees} fee receipt(s)` : ''}`,
      );
    },
    [apiFetch, hasPermission, showToast, user?.id],
  );

  const updateStudent = useCallback(
    async (studentId: string, patch: Partial<StudentRecord>) => {
      if (!hasPermission('canEdit')) {
        const err = new Error('You do not have permission to edit student details.');
        showToast(err.message);
        throw err;
      }
      const existing = students.find((s) => s.id === studentId || s.regNo === studentId);
      if (!existing) return;

      if (existing.status === 'Discontinued' && patch.status && patch.status !== 'Discontinued') {
        const err = new Error(
          'Manual status editing is disabled for Discontinued students. Upload a verified original AKNU Readmission Order (PDF or scan) to reinstate.',
        );
        showToast(err.message);
        throw err;
      }

      const normalizedPatch: Partial<StudentRecord> = { ...patch };
      if (typeof normalizedPatch.mobile === 'string') {
        normalizedPatch.mobile = cleanPhone(normalizedPatch.mobile);
      }
      if (typeof normalizedPatch.bloodGroup === 'string') {
        normalizedPatch.bloodGroup = bloodCanon(normalizedPatch.bloodGroup);
      }
      const merged: StudentRecord = { ...existing, ...normalizedPatch };
      merged.regNoPending = !String(merged.regNo || '').trim();
      merged.flaggedIssue = deriveIssue(merged);

      const resp = await apiFetch<{ student: StudentRecord; autoLinkedFees?: number }>(
        `/api/students/${encodeURIComponent(existing.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify(merged),
        },
      );
      const saved = resp.student || merged;
      setStudents((prev) => prev.map((s) => (s.id === existing.id ? saved : s)));
      if (Number(resp.autoLinkedFees) > 0) {
        void refreshExamFeesRef.current();
      }
      showToast(
        Number(resp.autoLinkedFees) > 0
          ? `Saved changes · Linked ${resp.autoLinkedFees} fee receipt(s)`
          : 'Saved changes',
      );
    },
    [apiFetch, hasPermission, showToast, students],
  );

  const setStudentDiscontinuation = useCallback(
    async (
      studentId: string,
      input: {
        status: StudentStatus;
        discontinuedReason?: string;
        discontinuedSemester?: number;
        breakOfStudyAvailed?: boolean;
        statusManuallyEdited?: boolean;
      },
    ) => {
      if (!hasPermission('canEdit')) {
        const err = new Error('You do not have permission to change student status.');
        showToast(err.message);
        throw err;
      }
      const existing = students.find((s) => s.id === studentId || s.regNo === studentId);
      if (!existing) return;

      if (existing.status === 'Discontinued' && input.status !== 'Discontinued') {
        const err = new Error(
          'Manual status editing is disabled for Discontinued students. Upload a verified original AKNU Readmission Order (PDF or scan) to reinstate.',
        );
        showToast(err.message);
        throw err;
      }

      const merged: StudentRecord = {
        ...existing,
        status: input.status,
        discontinuedReason:
          input.status === 'Discontinued' ? truncateStr(input.discontinuedReason || '', 160) : '',
        discontinuedSemester:
          input.status === 'Discontinued' ? Number(input.discontinuedSemester) || 0 : 0,
        breakOfStudyAvailed: Boolean(input.breakOfStudyAvailed),
        statusManuallyEdited:
          input.statusManuallyEdited !== undefined ? input.statusManuallyEdited : true,
      };

      const resp = await apiFetch<{ student: StudentRecord }>(
        `/api/students/${encodeURIComponent(existing.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify(merged),
        },
      );
      const saved = resp.student || merged;
      setStudents((prev) => prev.map((s) => (s.id === existing.id ? saved : s)));
      showToast(
        input.status === 'Discontinued'
          ? 'Student marked as Discontinued'
          : `Updated student status to ${input.status}`,
      );
    },
    [apiFetch, hasPermission, showToast, students],
  );

  const reEvaluateStudentStatus = useCallback(
    async (
      studentId: string,
      options?: { isRegularBatchCheck?: boolean; expectedSemester?: number },
    ) => {
      if (!hasPermission('canEdit')) {
        const err = new Error('You do not have permission to update student status.');
        showToast(err.message);
        throw err;
      }
      const target = students.find((s) => s.id === studentId || s.regNo === studentId);
      if (!target) return;

      if (target.status === 'Discontinued') {
        const err = new Error(
          'Auto-evaluate is disabled for Discontinued students. Upload a verified original AKNU Readmission Order (PDF or scan) to reinstate.',
        );
        showToast(err.message);
        throw err;
      }

      const stuPapers = results.filter((r) => r.studentId === target.id || r.regNo === target.regNo);
      const cohort = cohortProgressMap.get(
        canonicalCohortKey(target.course, target.batch, target.regNo),
      );
      const evalRes = evaluateStudentDiscontinuation(stuPapers, {
        isRegularBatchCheck: options?.isRegularBatchCheck,
        expectedSemester: options?.expectedSemester,
        fetchNotFound: options?.isRegularBatchCheck ? stuPapers.length === 0 : false,
        cohortCompletedSemester: cohort?.completedSemester,
        cohortPublishedSemesters: cohort?.publishedSemesters,
        batchLabel: target.batch,
        totalSemesters: target.totalSemesters || totalSemestersForCourse(target.course),
        readmittedSemester: target.readmittedSemester || 0,
        allowZeroPaperCohortCheck:
          Boolean(options?.isRegularBatchCheck) ||
          /synced from aknu|discontinued check/i.test(target.lastSynced || ''),
      });
      const stats = summarizeStudentPapers(stuPapers, target.course, target.regNo, target.batch);
      const semestersEntered = Math.max(stats.semestersEntered, target.semestersEntered || 0);
      const arrears = stuPapers.length > 0 ? stats.arrearsCount : target.arrearsCount;
      const nextStatus: StudentStatus = evalRes.discontinued
        ? 'Discontinued'
        : arrears > 0
          ? 'Arrears'
          : semestersEntered >= stats.totalSemesters
            ? 'Final'
            : 'Provisional';

      const merged: StudentRecord = {
        ...target,
        status: nextStatus,
        discontinuedReason: evalRes.discontinued ? evalRes.reason : '',
        discontinuedSemester: evalRes.discontinued ? evalRes.semester || 0 : 0,
        statusManuallyEdited: false,
        semestersEntered,
        totalSemesters: stats.totalSemesters,
        arrearsCount: arrears,
        cgpa: stuPapers.length > 0 ? stats.cgpa : target.cgpa,
        percentage: stuPapers.length > 0 ? stats.percentage : target.percentage,
        studentClass: stuPapers.length > 0 ? stats.studentClass : target.studentClass,
      };

      const resp = await apiFetch<{ student: StudentRecord }>(
        `/api/students/${encodeURIComponent(target.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify(merged),
        },
      );
      const saved = resp.student || merged;
      setStudents((prev) => prev.map((s) => (s.id === target.id ? saved : s)));
      showToast(
        evalRes.discontinued
          ? `Auto-evaluated: Discontinued (${evalRes.reason})`
          : `Auto-evaluated: ${nextStatus} (Rule 9 satisfied)`,
      );
    },
    [apiFetch, cohortProgressMap, hasPermission, results, showToast, students],
  );

  const deleteStudent = useCallback(
    async (studentId: string) => {
      if (!hasPermission('canDelete')) {
        const err = new Error('You do not have permission to delete students.');
        showToast(err.message);
        throw err;
      }
      await apiFetch(`/api/students/${encodeURIComponent(studentId)}`, {
        method: 'DELETE',
      });
      setStudents((prev) =>
        prev.map((s) => (s.id === studentId ? { ...s, deleted: true } : s)),
      );
      showToast('Student record removed');
    },
    [apiFetch, hasPermission, showToast],
  );

  const mergeFieldValues = useCallback(
    async (
      field: 'district' | 'caste' | 'admissionCategory',
      variants: string[],
      targetValue: string,
    ): Promise<number> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('You do not have permission to edit or merge records.');
        showToast(err.message);
        throw err;
      }
      const cleanTarget =
        field === 'district'
          ? cleanDistrict(targetValue)
          : field === 'admissionCategory'
            ? cleanAdmissionCategory(targetValue)
            : targetValue.trim();
      if (!cleanTarget || variants.length === 0) return 0;

      const toPersist: StudentRecord[] = [];
      const nextStudents = students.map((s) => {
        if (s.deleted) return s;
        if (!variants.includes(s[field])) return s;
        const updated = { ...s, [field]: cleanTarget };
        updated.flaggedIssue = deriveIssue(updated);
        toPersist.push(updated);
        return updated;
      });

      if (toPersist.length === 0) return 0;

      await apiFetch('/api/students/batch-edit', {
        method: 'POST',
        body: JSON.stringify({
          students: toPersist,
          reason: `Merged ${field} variants into "${cleanTarget}"`,
        }),
      });

      setStudents(nextStudents);
      showToast(`Merged ${toPersist.length} records into "${cleanTarget}"`);
      return toPersist.length;
    },
    [apiFetch, hasPermission, showToast, students],
  );

  const autoTidyRecords = useCallback(async (): Promise<number> => {
    if (!hasPermission('canEdit')) {
      const err = new Error('You do not have permission to edit or standardize records.');
      showToast(err.message);
      throw err;
    }
    const toPersist: StudentRecord[] = [];
    const nextStudents = students.map((s) => {
      if (s.deleted) return s;
      const nextDistrict = cleanDistrict(s.district);
      const nextState = cleanState(s.state);
      const nextMobile = cleanPhone(s.mobile);
      const nextBlood = bloodCanon(s.bloodGroup);
      const nextCat = cleanAdmissionCategory(s.admissionCategory);
      if (
        nextDistrict === s.district &&
        nextState === s.state &&
        nextMobile === s.mobile &&
        nextBlood === s.bloodGroup &&
        nextCat === s.admissionCategory
      ) {
        return s;
      }
      const updated: StudentRecord = {
        ...s,
        district: nextDistrict,
        state: nextState,
        mobile: nextMobile,
        bloodGroup: nextBlood,
        admissionCategory: nextCat,
      };
      updated.flaggedIssue = deriveIssue(updated);
      toPersist.push(updated);
      return updated;
    });

    if (toPersist.length > 0) {
      await apiFetch('/api/students/batch-edit', {
        method: 'POST',
        body: JSON.stringify({
          students: toPersist,
          reason: 'Auto-standardized spellings and phone/blood formats',
        }),
      });
      setStudents(nextStudents);
    }

    showToast(
      toPersist.length > 0
        ? `Standardized ${toPersist.length} student record(s)`
        : 'All stored spellings and numbers are already clean',
    );
    return toPersist.length;
  }, [apiFetch, hasPermission, showToast, students]);

  const bulkImportStudents = useCallback(
    async (rawRows: Record<string, unknown>[]): Promise<{ added: number; updated: number; skipped: number }> => {
      if (!hasPermission('canBulkUpload')) {
        const err = new Error('You do not have permission to perform bulk uploads.');
        showToast(err.message);
        throw err;
      }
      const rows = mapStudentSpreadsheetRows(rawRows);
      let added = 0;
      let updated = 0;
      let skipped = 0;
      const isUsableLawcetHt = (val: string): boolean => {
        const stripped = val.replace(/[^a-zA-Z0-9]/g, '');
        return stripped.length >= 4 && !/^0+$/.test(stripped);
      };

      const byId = new Map(students.map((s) => [s.id, s]));
      const byReg = new Map(
        students.filter((s) => Boolean(s.regNo)).map((s) => [sanitizeId(s.regNo), s]),
      );
      const byLawcet = new Map<string, StudentRecord>();
      for (const s of students) {
        if (s.lawcetHallTicket && isUsableLawcetHt(s.lawcetHallTicket)) {
          byLawcet.set(sanitizeId(s.lawcetHallTicket), s);
        }
      }
      const toPersistMap = new Map<string, StudentRecord>();

      const cleanPlaceholder = (incoming: unknown, max: number): string => {
        const clean = truncateStr(incoming, max);
        if (!clean || /^[-–—]+$/.test(clean) || /^(n\/?a|nil|null)$/i.test(clean)) return '';
        return clean;
      };

      const pick = (incoming: unknown, existingVal: string | undefined, max: number): string => {
        const clean = cleanPlaceholder(incoming, max);
        return clean || existingVal || '';
      };

      for (const row of rows) {
        const lawcetRaw = cleanPlaceholder(row['lawcetHallTicket'], 40).replace(/\s+/g, '');
        const lawcetHallTicket = isUsableLawcetHt(lawcetRaw) ? lawcetRaw : '';
        const rawRegNo = cleanPlaceholder(
          row['regNo'] ?? row['Registernumber'] ?? row['Register No.'] ?? row['Register Number'],
          32,
        ).replace(/\s+/g, '');
        const regNo = rawRegNo || lawcetHallTicket;
        const fullName = cleanPlaceholder(
          row['fullName'] ??
            row['FULL NAME AS PER SSC'] ??
            row['FULL NAME AS PER SSC (IN CAPITAL LETTERS)'] ??
            row['Student Name'],
          120,
        ).replace(/\s+/g, ' ');
        if (!regNo || !fullName) {
          skipped++;
          continue;
        }

        const idKey = sanitizeId(regNo);
        const regMatch = byReg.get(idKey);
        const lawcetMatch =
          !regMatch && lawcetHallTicket ? byLawcet.get(sanitizeId(lawcetHallTicket)) : undefined;
        // Only fall back to matching by LAWCET Hall Ticket if the existing record does not already
        // belong to a different official Register Number (prevents distinct students from ever colliding).
        const safeLawcetMatch =
          lawcetMatch &&
          (!rawRegNo ||
            !lawcetMatch.regNo ||
            sanitizeId(lawcetMatch.regNo) === idKey ||
            sanitizeId(lawcetMatch.regNo) === sanitizeId(lawcetHallTicket))
            ? lawcetMatch
            : undefined;
        const existing = regMatch || safeLawcetMatch;
        const targetId = existing?.id || idKey;
        const decoded = decodeRegNo(regNo);
        const course = normProgramme(
          cleanPlaceholder(row['course'] ?? row['Course'] ?? existing?.course ?? '', 60),
          regNo,
        );
        const rawBatch = cleanPlaceholder(
          row['batch'] ?? row['Batch'] ?? existing?.batch ?? decoded.batchLabel ?? defaultBatchForCourse(course),
          32,
        );
        const parsedBatch = parseBatchSpan(rawBatch);
        const excelBatch = parsedBatch
          ? formatBatchForStartYear(parsedBatch.startYear, course)
          : rawBatch || decoded.batchLabel || defaultBatchForCourse(course);

        // Preserve official readmission/transfer-in continuing cohort when an older batch Excel sheet is re-uploaded
        const isExistingReadmitted =
          existing &&
          (existing.transferStatus === 'Readmitted' || existing.transferStatus === 'Transferred In');
        const computedReadmittedCohort =
          isExistingReadmitted && existing.readmittedAcademicYear && existing.readmittedSemester
            ? computeContinuingBatch(
                course,
                existing.readmittedAcademicYear,
                existing.readmittedSemester,
                regNo,
              )?.continuingBatch || ''
            : '';
        const batch = isExistingReadmitted
          ? computedReadmittedCohort || existing.batch || excelBatch
          : excelBatch;
        const preservedOriginalBatch = isExistingReadmitted
          ? existing.originalBatch ||
            (decoded.batchLabel && decoded.batchLabel !== batch ? decoded.batchLabel : '') ||
            (excelBatch && excelBatch !== batch ? excelBatch : '')
          : existing?.originalBatch || '';

        const admissionNo = pick(row['admissionNo'], existing?.admissionNo, 40);
        const alternateMobile = cleanPhone(
          pick(row['alternateMobile'], existing?.alternateMobile, 24),
        );
        const rawMobile = cleanPhone(pick(row['mobile'] ?? row['Mobile'], existing?.mobile, 24));
        const mobile = rawMobile || alternateMobile;
        const parentMobile = cleanPhone(
          pick(row['parentMobile'], existing?.parentMobile || alternateMobile, 24),
        );
        const rawDistrict = pick(row['district'] ?? row['District'], existing?.district, 80);
        const district = rawDistrict ? cleanDistrict(rawDistrict) : '';
        const state = cleanState(pick(row['state'], existing?.state || 'Andhra Pradesh', 60));
        const caste = pick(row['caste'] ?? row['Caste'], existing?.caste, 32);
        const subCaste = pick(row['subCaste'], existing?.subCaste, 60);
        const dob = pick(row['dob'] ?? row['DOB'], existing?.dob, 32);
        const aadhaarMasked = pick(
          row['aadhaarMasked'] ?? row['Aadhaar'],
          existing?.aadhaarMasked,
          32,
        );
        const aadhaarName = pick(row['aadhaarName'], existing?.aadhaarName, 120);
        const identificationMarks = pick(
          row['identificationMarks'],
          existing?.identificationMarks,
          240,
        );
        const apaarId = pick(row['apaarId'], existing?.apaarId, 32);
        const rawBlood = pick(row['bloodGroup'], existing?.bloodGroup, 16);
        const bloodGroup = rawBlood ? bloodCanon(rawBlood) : '';
        const formEmail = pick(row['formEmail'], existing?.formEmail, 120).toLowerCase();
        const email = pick(row['email'], existing?.email || formEmail, 120).toLowerCase();
        const passportPhotoUrl = pick(row['passportPhotoUrl'], existing?.passportPhotoUrl, 500);
        const scholarshipRaw = pick(row['scholarship'], existing?.scholarship, 80);
        const scholarship = /^(yes|y|true|eligible)$/i.test(scholarshipRaw)
          ? 'Yes'
          : /^(no|n|false|not\s*eligible|nil|none)$/i.test(scholarshipRaw)
            ? 'No'
            : scholarshipRaw;
        const allotmentOrderUrl = pick(row['allotmentOrderUrl'], existing?.allotmentOrderUrl, 500);
        const fatherName = pick(row['fatherName'], existing?.fatherName, 120);
        const motherName = pick(row['motherName'], existing?.motherName, 120);
        const occupation = pick(row['occupation'], existing?.occupation, 80);
        const gender = pick(row['gender'], existing?.gender, 24);
        const admissionCategoryRaw = pick(row['admissionCategory'], existing?.admissionCategory, 60);
        const admissionCategory = admissionCategoryRaw
          ? cleanAdmissionCategory(admissionCategoryRaw)
          : '';
        const specialCategory =
          pick(row['specialCategory'], existing?.specialCategory, 80) || 'None';
        const lawcetRank = Number(row['lawcetRank']) || existing?.lawcetRank || 0;

        const doorNo = pick(row['doorNo'], existing?.doorNo, 60);
        const street = pick(row['street'], existing?.street, 120);
        const areaLocation = pick(row['areaLocation'], existing?.areaLocation, 100);
        const villageTown = pick(row['villageTown'], existing?.villageTown, 100);
        const mandal = pick(row['mandal'], existing?.mandal, 80);
        const pinCode = pick(row['pinCode'], existing?.pinCode, 12);
        const doorStreet =
          [doorNo, street].filter(Boolean).join(', ') ||
          pick(row['doorStreet'], existing?.doorStreet, 160);
        const areaMandal =
          [areaLocation, villageTown, mandal].filter(Boolean).join(', ') ||
          pick(row['areaMandal'], existing?.areaMandal, 180);

        const degreeCourseName = pick(row['degreeCourseName'], existing?.degreeCourseName, 100);
        const degreeBranch = pick(row['degreeBranch'], existing?.degreeBranch, 120);
        const degreeHallTicket = pick(row['degreeHallTicket'], existing?.degreeHallTicket, 40);
        const degreeCgpaPercentage = pick(
          row['degreeCgpaPercentage'],
          existing?.degreeCgpaPercentage,
          32,
        );
        const degreePassedYearMonth = pick(
          row['degreePassedYearMonth'],
          existing?.degreePassedYearMonth,
          40,
        );
        const degreeCollegeName = pick(row['degreeCollegeName'], existing?.degreeCollegeName, 160);
        const degreeUniversity = pick(row['degreeUniversity'], existing?.degreeUniversity, 160);

        const interBoardName = pick(row['interBoardName'], existing?.interBoardName, 100);
        const interOtherBoardName = pick(
          row['interOtherBoardName'],
          existing?.interOtherBoardName,
          100,
        );
        const interHallTicket = pick(row['interHallTicket'], existing?.interHallTicket, 40);
        const interPassedYearMonth = pick(
          row['interPassedYearMonth'],
          existing?.interPassedYearMonth,
          40,
        );
        const interInstitution = pick(row['interInstitution'], existing?.interInstitution, 160);
        const interGroup = pick(row['interGroup'], existing?.interGroup, 60);
        const interMarks = pick(row['interMarks'], existing?.interMarks, 32);
        const interPercentage = pick(row['interPercentage'], existing?.interPercentage, 16);
        const interBoardCombined =
          interOtherBoardName && (!interBoardName || /^other$/i.test(interBoardName))
            ? interOtherBoardName
            : [interBoardName, interOtherBoardName].filter(Boolean).join(' / ');
        const interBoardYear =
          [interBoardCombined, interPassedYearMonth].filter(Boolean).join(' · ') ||
          pick(row['interBoardYear'], existing?.interBoardYear, 80);

        const sscBoardName = pick(row['sscBoardName'], existing?.sscBoardName, 100);
        const sscOtherBoardName = pick(row['sscOtherBoardName'], existing?.sscOtherBoardName, 100);
        const sscPassedYearMonth = pick(
          row['sscPassedYearMonth'],
          existing?.sscPassedYearMonth,
          40,
        );
        const sscSchool = pick(row['sscSchool'], existing?.sscSchool, 160);
        const sscMedium = pick(row['sscMedium'], existing?.sscMedium, 32);
        const sscHallTicket = pick(row['sscHallTicket'], existing?.sscHallTicket, 40);
        const sscGpa = pick(row['sscGpa'], existing?.sscGpa, 32);
        const sscBoardCombined =
          sscOtherBoardName && (!sscBoardName || /^other$/i.test(sscBoardName))
            ? sscOtherBoardName
            : [sscBoardName, sscOtherBoardName].filter(Boolean).join(' / ');
        const sscBoardYear =
          [sscBoardCombined, sscPassedYearMonth].filter(Boolean).join(' · ') ||
          pick(row['sscBoardYear'], existing?.sscBoardYear, 80);

        const parsedCgpa = Number(row['cgpa']) || existing?.cgpa || 0;
        const parsedDob = parseDobMonthDay(dob);

        const baseRecord =
          existing ||
          buildStudentRecordDefaults({
            id: targetId,
            ownerId: user?.id,
            regNo,
            fullName,
            course,
            batch,
            lastSynced: 'Bulk uploaded · Verified',
            overrides: {
              admissionNo,
              cgpa: parsedCgpa,
              semestersEntered: Number(row['semestersEntered']) || 0,
              arrearsCount: Number(row['arrearsCount']) || 0,
              lawcetHallTicket,
              lawcetRank,
              admissionCategory,
              specialCategory,
              scholarship,
              allotmentOrderUrl,
              passportPhotoUrl,
              formEmail,
              gender,
              dob,
              age: Number(row['age']) || 0,
              bloodGroup,
              caste,
              subCaste,
              aadhaarMasked,
              aadhaarName,
              identificationMarks,
              apaarId,
              fatherName,
              motherName,
              parentMobile,
              alternateMobile,
              occupation,
              doorNo,
              street,
              areaLocation,
              villageTown,
              mandal,
              doorStreet,
              areaMandal,
              district,
              state,
              pinCode,
              mobile,
              email,
              degreeCourseName,
              degreeBranch,
              degreeHallTicket,
              degreeCgpaPercentage,
              degreePassedYearMonth,
              degreeCollegeName,
              degreeUniversity,
              interBoardName,
              interOtherBoardName,
              interHallTicket,
              interPassedYearMonth,
              interInstitution,
              interBoardYear,
              interGroup,
              interMarks,
              interPercentage,
              sscBoardName,
              sscOtherBoardName,
              sscPassedYearMonth,
              sscSchool,
              sscBoardYear,
              sscMedium,
              sscHallTicket,
              sscGpa,
            },
          });

        const merged: StudentRecord = {
          ...baseRecord,
          regNo: rawRegNo || existing?.regNo || regNo,
          admissionNo: admissionNo || baseRecord.admissionNo,
          fullName,
          course,
          batch,
          originalBatch: preservedOriginalBatch || baseRecord.originalBatch || '',
          lawcetHallTicket: lawcetHallTicket || baseRecord.lawcetHallTicket,
          lawcetRank,
          admissionCategory,
          specialCategory,
          scholarship,
          allotmentOrderUrl,
          passportPhotoUrl,
          formEmail,
          gender,
          dob,
          dobMonth: parsedDob.dobMonth ?? baseRecord.dobMonth,
          dobDay: parsedDob.dobDay ?? baseRecord.dobDay,
          bloodGroup,
          caste,
          subCaste,
          aadhaarMasked,
          aadhaarName,
          identificationMarks,
          apaarId,
          fatherName,
          motherName,
          parentMobile,
          alternateMobile,
          occupation,
          doorNo,
          street,
          areaLocation,
          villageTown,
          mandal,
          doorStreet,
          areaMandal,
          district,
          state,
          pinCode,
          mobile,
          email,
          degreeCourseName,
          degreeBranch,
          degreeHallTicket,
          degreeCgpaPercentage,
          degreePassedYearMonth,
          degreeCollegeName,
          degreeUniversity,
          interBoardName,
          interOtherBoardName,
          interHallTicket,
          interPassedYearMonth,
          interInstitution,
          interBoardYear,
          interGroup,
          interMarks,
          interPercentage,
          sscBoardName,
          sscOtherBoardName,
          sscPassedYearMonth,
          sscSchool,
          sscBoardYear,
          sscMedium,
          sscHallTicket,
          sscGpa,
          deleted: false,
        };
        merged.flaggedIssue = deriveIssue(merged);

        if (existing) updated++;
        else added++;

        if (existing && sanitizeId(existing.regNo) !== sanitizeId(merged.regNo)) {
          byReg.delete(sanitizeId(existing.regNo));
        }
        if (merged.regNo) byReg.set(sanitizeId(merged.regNo), merged);
        byId.set(merged.id, merged);
        if (merged.lawcetHallTicket && isUsableLawcetHt(merged.lawcetHallTicket)) {
          byLawcet.set(sanitizeId(merged.lawcetHallTicket), merged);
        }
        toPersistMap.set(merged.id, merged);
      }

      const toPersist = Array.from(toPersistMap.values());
      let autoLinkedFees = 0;
      if (toPersist.length > 0) {
        const importRes = await apiFetch<{ autoLinkedFees?: number }>('/api/students/bulk-import', {
          method: 'POST',
          body: JSON.stringify({ students: toPersist }),
        });
        autoLinkedFees = Number(importRes.autoLinkedFees) || 0;
        setStudents(Array.from(byId.values()));
        if (autoLinkedFees > 0) {
          apiFetch<{ items: ExamFeeRecord[]; lastSynced?: string | null }>('/api/exam-fees')
            .then((resp) => {
              setExamFees(resp.items || []);
              setExamFeesLastSynced(resp.lastSynced ?? null);
            })
            .catch(() => {});
        }
      }

      const feeNote = autoLinkedFees > 0 ? ` · Auto-linked ${autoLinkedFees} waiting fee receipt(s)` : '';
      if (added === 0 && updated === 0 && skipped > 0) {
        showToast(`Skipped ${skipped} row(s): missing Register Number or Full Name column/value`);
      } else if (skipped > 0) {
        showToast(`Uploaded ${added} new, updated ${updated}, skipped ${skipped} incomplete row(s)${feeNote}`);
      } else {
        showToast(`Uploaded ${added} new and updated ${updated} student records${feeNote}`);
      }
      return { added, updated, skipped };
    },
    [apiFetch, hasPermission, showToast, students, user?.id],
  );

  const bulkImportResults = useCallback(
    async (rows: Record<string, unknown>[]): Promise<{ imported: number }> => {
      if (!hasPermission('canBulkUpload')) {
        const err = new Error('You do not have permission to perform bulk uploads.');
        showToast(err.message);
        throw err;
      }
      const importedRecords: PaperResultRecord[] = [];
      const studentMap = new Map(students.map((s) => [sanitizeId(s.regNo), s]));
      const missingStudents = new Map<string, StudentRecord>();
      const defaultSession = currentAcademicSession();

      for (const row of rows) {
        const regNo = truncateStr(
          row['regNo'] ?? row['Register No.'] ?? row['Registernumber'] ?? row['registrationnumber'],
          32,
        ).replace(/\s+/g, '');
        const sem = Number(row['semester'] ?? row['Sem'] ?? 1) || 1;
        const rawSubject = truncateStr(row['subjectName'] ?? row['subject'] ?? row['Subject'], 140);
        const rawPaperNo = Number(row['paperNo'] ?? row['Paper'] ?? 0) || null;
        const regKey = sanitizeId(regNo);
        let student = studentMap.get(regKey) || missingStudents.get(regKey);
        const course = student?.course || normProgramme(truncateStr(row['course'], 60), regNo);
        const cKey = courseKeyOf(course, regNo);
        const catalogPaper = findCatalogPaper(cKey, sem, rawSubject, rawPaperNo);

        const paperCode = truncateStr(
          row['paperCode'] ??
            row['subjectCode'] ??
            (catalogPaper ? `${cKey === 'BALLB' ? 'BA' : 'BL'}${sem}0${catalogPaper.no}` : `P${rawPaperNo || 1}`),
          24,
        );
        if (!regNo || !paperCode) continue;

        if (!student) {
          const stub = buildStudentRecordDefaults({
            id: regKey,
            ownerId: user?.id,
            regNo,
            fullName: truncateStr(row['studentName'] ?? `Student ${regNo}`, 120),
            course,
            lastSynced: 'Created from results upload',
          });
          missingStudents.set(regKey, stub);
          student = stub;
        }

        const subjectTitle = rawSubject || catalogPaper?.name || `Paper ${paperCode}`;
        const spec = resolvePaperMaxMarks(
          cKey,
          sem,
          subjectTitle,
          catalogPaper?.no ?? rawPaperNo ?? extractPaperNoFromCode(paperCode),
        );

        const hasExplicitInternal = row['internal'] !== undefined || row['internalMarks'] !== undefined;
        const hasExplicitExternal = row['external'] !== undefined || row['externalMarks'] !== undefined;
        const rawInternal = Number(row['internal'] ?? row['internalMarks'] ?? 0) || 0;
        const rawExternal = Number(row['external'] ?? row['externalMarks'] ?? 0) || 0;
        const marksRaw = String(row['marks'] ?? row['totalMarks'] ?? '').trim().toUpperCase();
        const statusRaw = String(row['status'] ?? '').trim().toUpperCase();
        const isAb =
          marksRaw === 'AB' ||
          marksRaw === 'ABS' ||
          statusRaw === 'AB' ||
          statusRaw === 'ABS' ||
          statusRaw === 'ABSENT';

        let internalMarks = 0;
        let externalMarks = 0;
        let totalMarks = 0;

        if (!isAb) {
          if ((hasExplicitInternal || hasExplicitExternal) && (rawInternal > 0 || rawExternal > 0)) {
            internalMarks = spec.maxInternal === 0 ? 0 : Math.max(0, Math.min(spec.maxInternal, Math.round(rawInternal)));
            externalMarks =
              spec.maxExternal === 0
                ? 0
                : Math.max(
                    0,
                    Math.min(
                      spec.maxExternal,
                      Math.round(spec.maxInternal === 0 && rawExternal === 0 ? rawInternal : rawExternal),
                    ),
                  );
            totalMarks = marksRaw ? Math.max(0, Math.min(100, Number(marksRaw) || 0)) : internalMarks + externalMarks;
            if (marksRaw && internalMarks + externalMarks !== totalMarks) {
              const adjusted = splitMarksByPaperSpec(totalMarks, spec, false);
              internalMarks = adjusted.internalMarks;
              externalMarks = adjusted.externalMarks;
            }
          } else {
            const rawTotal = marksRaw ? Number(marksRaw) || 0 : rawInternal + rawExternal;
            const split = splitMarksByPaperSpec(rawTotal, spec, false);
            internalMarks = split.internalMarks;
            externalMarks = split.externalMarks;
            totalMarks = split.totalMarks;
          }
        }

        const graded = gradeFromMarks(totalMarks, regNo, student.batch, isAb);
        const status: PaperResultRecord['status'] = isAb
          ? 'AB'
          : ['P', 'PASS', 'PASSED'].includes(statusRaw)
            ? 'Pass'
            : ['F', 'FAIL', 'FAILED'].includes(statusRaw)
              ? 'Fail'
              : graded.status;
        const grade = isAb ? 'AB' : status === 'Fail' ? 'F' : graded.grade;
        const gradePoint = status === 'Pass' ? graded.gradePoint : 0;
        const id = sanitizeId(`${regNo}-${paperCode}`);
        const sessionLabel = truncateStr(row['session'] ?? defaultSession, 32) || defaultSession;
        const existingRes = results.find((r) => r.id === id);

        const importedResultDate =
          normalizeResultDateIso(
            String(row['resultDate'] ?? row['releaseDate'] ?? row['Result Date'] ?? ''),
          ) || existingRes?.resultDate || '';

        importedRecords.push({
          id,
          ownerId: existingRes?.ownerId || user?.id,
          studentId: sanitizeId(student.id || regNo),
          regNo,
          studentName: student.fullName,
          course,
          semester: sem,
          session: sessionLabel,
          paperCode,
          subject: subjectTitle,
          internalMarks,
          externalMarks,
          totalMarks,
          credits: Number(row['credits'] ?? spec.credits) || spec.credits,
          grade,
          gradePoint,
          status,
          clearedThrough:
            status === 'Pass'
              ? (truncateStr(row['clearedThrough'] ?? 'Regular', 40) as PaperResultRecord['clearedThrough'])
              : 'Not cleared',
          clearedDate: status === 'Pass' ? sessionLabel : 'Not cleared',
          ...(importedResultDate ? { resultDate: importedResultDate } : {}),
          attempts: 1,
        });
      }

      if (importedRecords.length > 0) {
        const mergedResultsById = new Map(results.map((r) => [r.id, r]));
        for (const rec of importedRecords) mergedResultsById.set(rec.id, rec);
        const allMergedResults = Array.from(mergedResultsById.values());

        const touchedRegs = new Set(importedRecords.map((r) => sanitizeId(r.regNo)));
        const updatedStudentsList: StudentRecord[] = [];
        let autoDiscontinuedCount = 0;

        const combinedStudents = [...students];
        const existingIds = new Set(students.map((s) => sanitizeId(s.regNo)));
        for (const stub of missingStudents.values()) {
          if (!existingIds.has(sanitizeId(stub.regNo))) {
            combinedStudents.push(stub);
          }
        }
        const postImportCohortMap = computeCohortProgressMap(combinedStudents, allMergedResults);
        const touchedCohortKeys = new Set<string>();
        for (const s of combinedStudents) {
          if (s.deleted || !touchedRegs.has(sanitizeId(s.regNo))) continue;
          const ck = canonicalCohortKey(s.course, s.batch, s.regNo);
          if (ck) touchedCohortKeys.add(ck);
        }

        const nextStudents = combinedStudents.map((s) => {
          if (s.deleted) return s;
          const isTouched = touchedRegs.has(sanitizeId(s.regNo));
          const ck = canonicalCohortKey(s.course, s.batch, s.regNo);
          const inTouchedCohort = Boolean(ck && touchedCohortKeys.has(ck));
          if (!isTouched && !inTouchedCohort) return s;

          const stuPapers = allMergedResults.filter(
            (r) => sanitizeId(r.regNo) === sanitizeId(s.regNo) || r.studentId === s.id,
          );
          const cohort = ck ? postImportCohortMap.get(ck) : undefined;
          const hasBeenSynced = /synced from aknu|discontinued check/i.test(s.lastSynced || '');
          const stats = summarizeStudentPapers(stuPapers, s.course, s.regNo, s.batch);
          const evalRes = evaluateStudentDiscontinuation(stuPapers, {
            cohortCompletedSemester: cohort?.completedSemester,
            cohortPublishedSemesters: cohort?.publishedSemesters,
            batchLabel: s.batch,
            totalSemesters: stats.totalSemesters,
            readmittedSemester: s.readmittedSemester || 0,
            allowZeroPaperCohortCheck: hasBeenSynced,
          });

          if (!isTouched) {
            if (
              s.status === 'Discontinued' ||
              s.status === 'Final' ||
              s.statusManuallyEdited ||
              s.transferStatus === 'Transferred Out' ||
              (stuPapers.length === 0 && !hasBeenSynced) ||
              !evalRes.discontinued
            ) {
              return s;
            }
            autoDiscontinuedCount++;
            const updatedCohortDisc: StudentRecord = {
              ...s,
              status: 'Discontinued',
              discontinuedReason: evalRes.reason,
              discontinuedSemester: evalRes.semester || 0,
            };
            updatedStudentsList.push(updatedCohortDisc);
            return updatedCohortDisc;
          }

          let nextStatus = s.status;
          let discontinuedReason = s.discontinuedReason || '';
          let discontinuedSemester = s.discontinuedSemester || 0;

          const canRestoreFalseAbDisc =
            s.status === 'Discontinued' &&
            !s.statusManuallyEdited &&
            s.transferStatus !== 'Transferred Out' &&
            (s.discontinuedReason || '').startsWith('Discontinued — Marked AB in all papers') &&
            !evalRes.discontinued &&
            stats.semestersEntered > 0;

          if ((s.status !== 'Discontinued' || canRestoreFalseAbDisc) && !s.statusManuallyEdited) {
            if (evalRes.discontinued) {
              nextStatus = 'Discontinued';
              discontinuedReason = evalRes.reason;
              discontinuedSemester = evalRes.semester || 0;
              autoDiscontinuedCount++;
            } else {
              discontinuedReason = '';
              discontinuedSemester = 0;
              nextStatus =
                stats.arrearsCount > 0
                  ? 'Arrears'
                  : stats.semestersEntered >= stats.totalSemesters
                    ? 'Final'
                    : 'Provisional';
            }
          }

          const updated: StudentRecord = {
            ...s,
            semestersEntered: Math.max(stats.semestersEntered, s.semestersEntered || 0),
            totalSemesters: stats.totalSemesters,
            arrearsCount: stats.arrearsCount,
            cgpa: stats.cgpa,
            percentage: stats.percentage,
            studentClass: stats.studentClass,
            status: nextStatus,
            discontinuedReason,
            discontinuedSemester,
          };
          updatedStudentsList.push(updated);
          return updated;
        });

        const studentUpdatesMap = new Map<string, StudentRecord>();
        for (const stub of missingStudents.values()) studentUpdatesMap.set(stub.id, stub);
        for (const stu of updatedStudentsList) studentUpdatesMap.set(stu.id, stu);

        const dedupedResults = Array.from(new Map(importedRecords.map((r) => [r.id, r])).values());

        const importRes = await apiFetch<{ autoLinkedExams?: number }>('/api/results/bulk-import', {
          method: 'POST',
          body: JSON.stringify({
            students: Array.from(studentUpdatesMap.values()),
            papers: dedupedResults,
          }),
        });

        setResults(allMergedResults);
        setStudents(nextStudents);

        if (importRes.autoLinkedExams && importRes.autoLinkedExams > 0) {
          apiFetch<{ exams: ExamScheduleRecord[] }>('/api/exams')
            .then((r) => setExamSchedules(r.exams || []))
            .catch(() => {});
        }

        const discNote =
          autoDiscontinuedCount > 0
            ? ` (${autoDiscontinuedCount} flagged Discontinued)`
            : '';
        const examNote =
          importRes.autoLinkedExams && importRes.autoLinkedExams > 0
            ? ` · Auto-linked ${importRes.autoLinkedExams} exam timetable${importRes.autoLinkedExams === 1 ? '' : 's'}`
            : '';
        showToast(`Imported ${importedRecords.length} paper results${discNote}${examNote}`);
      }

      return { imported: importedRecords.length };
    },
    [apiFetch, hasPermission, results, showToast, students, user?.id],
  );

  const saveManualResults = useCallback(
    async (input: {
      studentId: string;
      semester: number;
      session: string;
      isRegularSemesterEntry?: boolean;
      papers: {
        id?: string;
        paperCode: string;
        subject: string;
        internalMarks: number;
        externalMarks: number;
        credits: number;
        isAbsent: boolean;
        overrideGrade?: string;
        attemptMode: 'Regular' | 'Supplementary' | 'Revaluation';
        attempts?: number;
      }[];
    }): Promise<{ savedCount: number; cgpa: number; arrearsCount: number; autoDiscontinued: boolean }> => {
      if (!hasPermission('canAdd') && !hasPermission('canEdit')) {
        const err = new Error('You do not have permission to add or edit results.');
        showToast(err.message);
        throw err;
      }
      const target = activeStudents.find((s) => s.id === input.studentId || s.regNo === input.studentId);
      if (!target) throw new Error('Student record not found.');

      const semester = Math.max(1, Math.min(10, Number(input.semester) || 1));
      const fallbackSession = currentAcademicSession();
      const session = truncateStr(input.session || fallbackSession, 32) || fallbackSession;
      const cKey = courseKeyOf(target.course, target.regNo);
      const existingForStudent = results.filter(
        (r) => r.studentId === target.id || r.regNo === target.regNo,
      );

      const savedPapers: PaperResultRecord[] = [];
      for (let i = 0; i < input.papers.length; i++) {
        const p = input.papers[i];
        const subject = truncateStr(p.subject, 140);
        const paperCode = truncateStr(p.paperCode || `P${semester}0${i + 1}`, 24);
        if (!subject || !paperCode) continue;

        const existingMatch =
          (p.id ? existingForStudent.find((e) => e.id === p.id) : undefined) ||
          existingForStudent.find(
            (e) =>
              e.semester === semester &&
              (e.paperCode.toLowerCase() === paperCode.toLowerCase() ||
                normKey(e.subject) === normKey(subject)),
          );

        const spec = resolvePaperMaxMarks(cKey, semester, subject, extractPaperNoFromCode(paperCode));
        const internalMarks =
          p.isAbsent || spec.maxInternal === 0
            ? 0
            : Math.max(0, Math.min(spec.maxInternal, Math.round(Number(p.internalMarks) || 0)));
        const externalMarks =
          p.isAbsent || spec.maxExternal === 0
            ? 0
            : Math.max(0, Math.min(spec.maxExternal, Math.round(Number(p.externalMarks) || 0)));
        const rawTotal = p.isAbsent ? 0 : Math.max(0, Math.min(100, internalMarks + externalMarks));

        const computed = gradeFromMarks(rawTotal, target.regNo, target.batch, p.isAbsent);
        const override = p.overrideGrade && p.overrideGrade !== 'AUTO' ? p.overrideGrade.trim().toUpperCase() : '';

        let finalGrade = computed.grade;
        let finalGp = computed.gradePoint;
        let finalStatus: PaperResultRecord['status'] = computed.status;
        let finalTotal = rawTotal;
        let finalInt = internalMarks;
        let finalExt = externalMarks;

        if (override) {
          if (override === 'AB' || override === 'ABS') {
            finalGrade = 'AB';
            finalGp = 0;
            finalStatus = 'AB';
            finalTotal = 0;
            finalInt = 0;
            finalExt = 0;
          } else if (override === 'F' || override === 'FAIL') {
            finalGrade = 'F';
            finalGp = 0;
            finalStatus = 'Fail';
            if (finalTotal >= 40 || finalTotal === 0) {
              const split = splitMarksByPaperSpec(approximateMarksForGrade('F'), spec, false);
              finalTotal = split.totalMarks;
              finalInt = split.internalMarks;
              finalExt = split.externalMarks;
            }
          } else {
            finalGrade = override;
            const gp = gradePointForLetter(override, computed.scale) || gradePointForLetter(override, 'old');
            finalGp = gp;
            finalStatus = 'Pass';
            if (finalTotal < 40) {
              const split = splitMarksByPaperSpec(approximateMarksForGrade(override), spec, false);
              finalTotal = split.totalMarks;
              finalInt = split.internalMarks;
              finalExt = split.externalMarks;
            }
          }
        }

        const credits = Math.max(1, Math.min(10, Number(p.credits) || spec.credits));
        const attempts = Math.max(1, Number(p.attempts) || (existingMatch ? existingMatch.attempts : 1));
        const id = sanitizeId(existingMatch?.id || `${target.regNo}-${paperCode}`);

        savedPapers.push({
          id,
          ownerId: existingMatch?.ownerId || user?.id,
          studentId: sanitizeId(target.id),
          regNo: target.regNo,
          studentName: target.fullName,
          course: target.course,
          semester,
          session,
          paperCode,
          subject,
          internalMarks: finalInt,
          externalMarks: finalExt,
          totalMarks: finalTotal,
          credits,
          grade: finalGrade,
          status: finalStatus,
          clearedThrough: finalStatus === 'Pass' ? p.attemptMode : 'Not cleared',
          clearedDate: finalStatus === 'Pass' ? session : 'Not cleared',
          ...(existingMatch?.resultDate ? { resultDate: existingMatch.resultDate } : {}),
          attempts,
          history:
            finalStatus === 'Pass'
              ? `${finalGrade} (${p.attemptMode === 'Regular' ? 'Reg' : p.attemptMode === 'Supplementary' ? 'Supp' : 'RV'} ${session})`
              : `${finalGrade} (${session})`,
          gradePoint: finalGp,
        });
      }

      if (savedPapers.length === 0) {
        throw new Error('Add at least one paper with a subject name and paper code.');
      }

      const savedById = new Map(savedPapers.map((p) => [p.id, p]));
      const mergedForStudentMap = new Map(existingForStudent.map((p) => [p.id, p]));
      for (const p of savedPapers) mergedForStudentMap.set(p.id, p);
      const mergedStudentPapers = Array.from(mergedForStudentMap.values());

      const targetCohort = cohortProgressMap.get(
        canonicalCohortKey(target.course, target.batch, target.regNo),
      );
      const evalDiscontinuation = evaluateStudentDiscontinuation(mergedStudentPapers, {
        isRegularBatchCheck: input.isRegularSemesterEntry,
        expectedSemester: semester,
        cohortCompletedSemester: targetCohort?.completedSemester,
        cohortPublishedSemesters: targetCohort?.publishedSemesters,
        batchLabel: target.batch,
        totalSemesters: target.totalSemesters || totalSemestersForCourse(target.course),
        readmittedSemester: target.readmittedSemester || 0,
      });

      const stats = summarizeStudentPapers(
        mergedStudentPapers,
        target.course,
        target.regNo,
        target.batch,
      );
      const maxSem = Math.max(stats.semestersEntered, target.semestersEntered || 0);
      const arrearsCount = stats.arrearsCount;
      const cgpa = stats.cgpa;
      const percentage = stats.percentage;
      const studentClass = stats.studentClass;

      let nextStatus = target.status;
      let discontinuedReason = target.discontinuedReason || '';
      let discontinuedSemester = target.discontinuedSemester || 0;
      let autoDiscontinued = false;

      const canRestoreManualAbDisc =
        target.status === 'Discontinued' &&
        !target.statusManuallyEdited &&
        target.transferStatus !== 'Transferred Out' &&
        (target.discontinuedReason || '').startsWith('Discontinued — Marked AB in all papers') &&
        !evalDiscontinuation.discontinued &&
        mergedStudentPapers.length > 0;

      if ((target.status !== 'Discontinued' || canRestoreManualAbDisc) && !target.statusManuallyEdited) {
        if (evalDiscontinuation.discontinued) {
          nextStatus = 'Discontinued';
          discontinuedReason = evalDiscontinuation.reason;
          discontinuedSemester = evalDiscontinuation.semester || semester;
          autoDiscontinued = true;
        } else {
          discontinuedReason = '';
          discontinuedSemester = 0;
          nextStatus =
            arrearsCount > 0
              ? 'Arrears'
              : maxSem >= stats.totalSemesters
                ? 'Final'
                : 'Provisional';
        }
      }

      const updatedStudent: StudentRecord = {
        ...target,
        semestersEntered: maxSem,
        totalSemesters: stats.totalSemesters,
        arrearsCount,
        cgpa,
        percentage,
        studentClass,
        status: nextStatus,
        discontinuedReason,
        discontinuedSemester,
        lastSynced: `Entered manually on ${new Date().toLocaleDateString('en-GB', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
        })}`,
      };

      const saveRes = await apiFetch<{ autoLinkedExams?: number }>('/api/results/save-manual', {
        method: 'POST',
        body: JSON.stringify({ student: updatedStudent, papers: savedPapers }),
      });

      setResults((prev) => {
        const existingUpdated = prev.map((r) => savedById.get(r.id) || r);
        const prevIds = new Set(prev.map((r) => r.id));
        const brandNew = savedPapers.filter((p) => !prevIds.has(p.id));
        return [...brandNew, ...existingUpdated];
      });
      setStudents((prev) => prev.map((s) => (s.id === target.id ? updatedStudent : s)));

      if (saveRes.autoLinkedExams && saveRes.autoLinkedExams > 0) {
        apiFetch<{ exams: ExamScheduleRecord[] }>('/api/exams')
          .then((r) => setExamSchedules(r.exams || []))
          .catch(() => {});
      }

      showToast(
        autoDiscontinued
          ? `Saved ${savedPapers.length} paper(s) for ${target.fullName} — flagged Discontinued (${discontinuedReason})`
          : `Saved ${savedPapers.length} paper result(s) for ${target.fullName} (Sem ${semester})${
              saveRes.autoLinkedExams ? ' · Exam result date auto-detected' : ''
            }`,
      );

      return {
        savedCount: savedPapers.length,
        cgpa,
        arrearsCount,
        autoDiscontinued,
      };
    },
    [activeStudents, apiFetch, cohortProgressMap, hasPermission, results, showToast, user?.id],
  );

  const applyAknuFetchedStudent = useCallback(
    async (
      regNo: string,
      fetched: { rows: AknuIncomingRow[]; name: string; partial: boolean; note: string },
      options?: {
        isRegularBatchCheck?: boolean;
        expectedSemester?: number;
        cohortProgressOverride?: CohortProgressInfo;
      },
    ): Promise<{
      student: StudentRecord;
      added: number;
      updated: number;
      kept: number;
      autoDiscontinued: boolean;
    }> => {
      const existingStudent = students.find((s) => s.regNo === regNo || s.id === sanitizeId(regNo));
      const decoded = decodeRegNo(regNo);
      const studentId = existingStudent?.id || sanitizeId(regNo);
      const studentName = existingStudent?.fullName || fetched.name || `Student ${regNo}`;
      const course = existingStudent?.course || decoded.courseDisplay || 'LL.B. (3-Year)';
      const batch = existingStudent?.batch || decoded.batchLabel || defaultBatchForCourse(course);

      const existingPapers = results.filter((r) => r.regNo === regNo || r.studentId === studentId);
      const folded = foldAknuRowsToPapers(
        studentId,
        regNo,
        studentName,
        course,
        batch,
        fetched.rows,
        existingPapers,
      );

      const mergedMap = new Map(existingPapers.map((p) => [p.id, p]));
      for (const p of folded.papers) mergedMap.set(p.id, p);
      const mergedStudentPapers = Array.from(mergedMap.values());

      const cohort =
        options?.cohortProgressOverride ||
        cohortProgressMap.get(canonicalCohortKey(course, batch, regNo));

      const evalDiscontinuation = evaluateStudentDiscontinuation(mergedStudentPapers, {
        isRegularBatchCheck: options?.isRegularBatchCheck,
        expectedSemester: options?.expectedSemester,
        fetchNotFound: fetched.rows.length === 0 && existingPapers.length === 0,
        cohortCompletedSemester: cohort?.completedSemester,
        cohortPublishedSemesters: cohort?.publishedSemesters,
        batchLabel: batch,
        totalSemesters: existingStudent?.totalSemesters || totalSemestersForCourse(course),
        readmittedSemester: existingStudent?.readmittedSemester || 0,
        allowZeroPaperCohortCheck: true,
      });

      const stats = summarizeStudentPapers(mergedStudentPapers, course, regNo, batch);
      const maxSem = Math.max(stats.semestersEntered, existingStudent?.semestersEntered || 0);
      const totalArrears = stats.arrearsCount;

      let nextStatus: StudentStatus;
      let discontinuedReason = existingStudent?.discontinuedReason || '';
      let discontinuedSemester = existingStudent?.discontinuedSemester || 0;
      let autoDiscontinued = false;

      const fetchedHighestSem = folded.papers.reduce(
        (mx, p) => (p.semester > mx ? p.semester : mx),
        0,
      );
      const wasAutoAllAbDiscontinued =
        existingStudent?.status === 'Discontinued' &&
        (existingStudent.discontinuedReason || '').startsWith('Discontinued — Marked AB in all papers');
      const canRestoreAutoFlaggedFromFreshAknu =
        existingStudent?.status === 'Discontinued' &&
        !existingStudent.statusManuallyEdited &&
        existingStudent.transferStatus !== 'Transferred Out' &&
        !evalDiscontinuation.discontinued &&
        ((folded.added > 0 || folded.updated > 0) &&
          fetchedHighestSem >= (existingStudent.discontinuedSemester || 1) ||
          (wasAutoAllAbDiscontinued && evalDiscontinuation.rule9EligibleSemesters.length > 0));

      if (
        (existingStudent?.status === 'Discontinued' && !canRestoreAutoFlaggedFromFreshAknu) ||
        existingStudent?.statusManuallyEdited
      ) {
        nextStatus = existingStudent.status;
      } else if (evalDiscontinuation.discontinued) {
        nextStatus = 'Discontinued';
        discontinuedReason = evalDiscontinuation.reason;
        discontinuedSemester = evalDiscontinuation.semester || 0;
        autoDiscontinued = true;
      } else if (mergedStudentPapers.length > 0) {
        discontinuedReason = '';
        discontinuedSemester = 0;
        nextStatus =
          totalArrears > 0
            ? 'Arrears'
            : maxSem >= stats.totalSemesters
              ? 'Final'
              : 'Provisional';
      } else {
        nextStatus = existingStudent?.status || 'Provisional';
      }

      const baseStudent =
        existingStudent ||
        buildStudentRecordDefaults({
          id: studentId,
          ownerId: user?.id,
          regNo,
          fullName: studentName,
          course,
          batch,
          lastSynced: 'Synced from AKNU portal',
        });

      const updatedStudent: StudentRecord = {
        ...baseStudent,
        semestersEntered: maxSem,
        totalSemesters: stats.totalSemesters,
        arrearsCount:
          mergedStudentPapers.length > 0 ? totalArrears : existingStudent?.arrearsCount || 0,
        cgpa: mergedStudentPapers.length > 0 ? stats.cgpa : existingStudent?.cgpa || 0,
        percentage:
          mergedStudentPapers.length > 0 ? stats.percentage : existingStudent?.percentage || 0,
        studentClass:
          mergedStudentPapers.length > 0
            ? stats.studentClass
            : existingStudent?.studentClass || 'Not evaluated',
        status: nextStatus,
        discontinuedReason,
        discontinuedSemester,
        lastSynced: `Synced from AKNU on ${new Date().toLocaleDateString('en-GB', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
        })} · ${autoDiscontinued ? 'Discontinued check' : fetched.partial ? 'Partial' : 'Verified'}`,
      };
      updatedStudent.flaggedIssue = deriveIssue(updatedStudent);

      if (folded.papers.length > 0 || autoDiscontinued) {
        const aknuSaveRes = await apiFetch<{ autoLinkedExams?: number }>('/api/aknu/save', {
          method: 'POST',
          body: JSON.stringify({
            student: updatedStudent,
            papers: folded.papers,
          }),
        });
        if (aknuSaveRes.autoLinkedExams && aknuSaveRes.autoLinkedExams > 0) {
          apiFetch<{ exams: ExamScheduleRecord[] }>('/api/exams')
            .then((r) => setExamSchedules(r.exams || []))
            .catch(() => {});
        }
      }

      if (folded.papers.length > 0) {
        setResults((prev) => {
          const byId = new Map(prev.map((r) => [r.id, r]));
          for (const p of folded.papers) byId.set(p.id, p);
          return Array.from(byId.values());
        });
      }

      setStudents((prev) => {
        const exists = prev.some((s) => s.id === updatedStudent.id || s.regNo === regNo);
        if (exists) {
          return prev.map((s) =>
            s.id === updatedStudent.id || s.regNo === regNo ? updatedStudent : s,
          );
        }
        return [updatedStudent, ...prev];
      });

      return {
        student: updatedStudent,
        added: folded.added,
        updated: folded.updated,
        kept: folded.kept,
        autoDiscontinued,
      };
    },
    [apiFetch, cohortProgressMap, results, students, user?.id],
  );

  const lookupAknuLive = useCallback(
    async (regNo: string, includeAll: boolean): Promise<AknuLookupResponse> => {
      return apiFetch<AknuLookupResponse>(
        `/api/aknu/lookup?reg=${encodeURIComponent(regNo.trim())}&all=${includeAll ? '1' : '0'}`,
      );
    },
    [apiFetch],
  );

  const saveAknuLookupToRecords = useCallback(
    async (
      regNo: string,
      parsed: { rows: AknuIncomingRow[]; name: string; partial: boolean; note: string },
      options?: { isRegularBatchCheck?: boolean; expectedSemester?: number },
    ) => {
      if (!hasPermission('canAknuSync')) {
        const err = new Error('You do not have permission to save AKNU results to records.');
        showToast(err.message);
        throw err;
      }
      const res = await applyAknuFetchedStudent(regNo.trim(), parsed, options);
      showToast(
        res.autoDiscontinued
          ? `Saved ${res.student.fullName} — flagged Discontinued (${res.student.discontinuedReason})`
          : `Saved ${parsed.rows.length} AKNU row(s) for ${res.student.fullName} (${res.added} new, ${res.updated} updated, ${res.kept} marks kept)`,
      );
      return {
        studentId: res.student.id,
        added: res.added,
        updated: res.updated,
        kept: res.kept,
      };
    },
    [applyAknuFetchedStudent, hasPermission, showToast],
  );

  const fetchSingleStudentFromAknu = useCallback(
    async (
      studentId: string,
      options?: { isRegularBatchCheck?: boolean; expectedSemester?: number },
    ) => {
      if (!hasPermission('canAknuSync')) {
        const err = new Error('You do not have permission to run AKNU sync.');
        showToast(err.message);
        throw err;
      }
      const stu = activeStudents.find((s) => s.id === studentId || s.regNo === studentId);
      if (!stu) throw new Error('Student not found');
      const res = await apiFetch<{
        rows: AknuIncomingRow[];
        name: string;
        partial: boolean;
        note: string;
      }>(`/api/aknu/fetch?regNo=${encodeURIComponent(stu.regNo)}`, {
        method: 'POST',
      });
      const applied = await applyAknuFetchedStudent(stu.regNo, res, options);
      showToast(
        applied.autoDiscontinued
          ? `${stu.fullName} flagged Discontinued (${applied.student.discontinuedReason})`
          : res.rows.length > 0
            ? `AKNU fetched ${res.rows.length} rows (${applied.added} added, ${applied.updated} updated, ${applied.kept} kept)`
            : res.note || 'No published AKNU results found for this register number',
      );
      return {
        papers: res.rows.length,
        added: applied.added,
        updated: applied.updated,
        kept: applied.kept,
        partial: res.partial,
        note: res.note,
      };
    },
    [activeStudents, apiFetch, applyAknuFetchedStudent, hasPermission, showToast],
  );

  const cancelAknuSync = useCallback(async () => {
    try {
      const res = await apiFetch<{ job: AknuBatchJobStatus | null }>('/api/aknu/cancel', {
        method: 'POST',
      });
      if (res.job) setAknuJob(res.job);
      showToast('Cancelling AKNU sync...');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to cancel sync');
    }
  }, [apiFetch, showToast]);

  const runSelectedAknuSync = useCallback(
    async (options: {
      regNos: string[];
      regularRegNos: string[];
      expectedSemester?: number;
      labelCourse: string;
      labelBatch: string;
    }): Promise<SyncLogRecord & { discontinuedCount: number }> => {
      if (!hasPermission('canAknuSync')) {
        const err = new Error('You do not have permission to run AKNU batch sync.');
        showToast(err.message);
        throw err;
      }
      const uniqueRegs = Array.from(
        new Set(options.regNos.map((r) => r.trim()).filter((r) => /^\d{8,14}$/.test(r))),
      );
      if (uniqueRegs.length === 0) {
        throw new Error('Select at least one student with an 8–14 digit AKNU register number.');
      }
      const regularSet = new Set(options.regularRegNos.map((r) => r.trim()));

      const start = await apiFetch<{ job: AknuBatchJobStatus }>('/api/aknu/sync', {
        method: 'POST',
        body: JSON.stringify({ regNos: uniqueRegs }),
      });

      let jobState = start.job;
      setAknuJob(jobState);

      while (jobState.running) {
        await new Promise((r) => setTimeout(r, 800));
        const poll = await apiFetch<{ job: AknuBatchJobStatus | null }>('/api/aknu/status');
        if (!poll.job) break;
        jobState = poll.job;
        setAknuJob(jobState);
      }

      const extraSemestersByReg = new Map<string, Set<number>>();
      if (jobState.resultsByReg) {
        for (const [reg, fetched] of Object.entries(jobState.resultsByReg)) {
          const semSet = new Set<number>();
          for (const row of fetched.rows || []) {
            if (row.semester && row.semester >= 1) semSet.add(row.semester);
          }
          if (semSet.size > 0) extraSemestersByReg.set(reg, semSet);
        }
      }
      const postSyncCohortMap = computeCohortProgressMap(
        activeStudents,
        results,
        extraSemestersByReg,
      );
      const resolveCohortForReg = (reg: string): CohortProgressInfo | undefined => {
        const stu = activeStudents.find((s) => s.regNo === reg || s.id === sanitizeId(reg));
        const decoded = decodeRegNo(reg);
        const course = stu?.course || decoded.courseDisplay || 'LL.B. (3-Year)';
        const batch = stu?.batch || decoded.batchLabel || defaultBatchForCourse(course);
        const ck = canonicalCohortKey(course, batch, reg);
        return ck ? postSyncCohortMap.get(ck) : undefined;
      };

      let autoDiscontinuedCount = 0;
      const handledRegs = new Set<string>();

      if (jobState.resultsByReg) {
        for (const [reg, fetched] of Object.entries(jobState.resultsByReg)) {
          handledRegs.add(reg);
          const applied = await applyAknuFetchedStudent(reg, fetched, {
            isRegularBatchCheck: regularSet.has(reg),
            expectedSemester: options.expectedSemester,
            cohortProgressOverride: resolveCohortForReg(reg),
          });
          if (applied.autoDiscontinued) autoDiscontinuedCount++;
        }
      }

      for (const errItem of jobState.errors) {
        if (handledRegs.has(errItem.regNo)) continue;
        if (!regularSet.has(errItem.regNo)) continue;
        if (/404|not found|no result/i.test(errItem.error)) {
          const applied = await applyAknuFetchedStudent(
            errItem.regNo,
            { rows: [], name: '', partial: false, note: errItem.error },
            {
              isRegularBatchCheck: true,
              expectedSemester: options.expectedSemester,
              cohortProgressOverride: resolveCohortForReg(errItem.regNo),
            },
          );
          if (applied.autoDiscontinued) autoDiscontinuedCount++;
        }
      }

      const okCount = jobState.ok;
      const errCount = jobState.failed;
      const hasPartial = jobState.partial > 0 || errCount > 0;

      const newLog: SyncLogRecord = {
        id: sanitizeId(`sync-${Date.now()}`),
        course: options.labelCourse,
        batch: options.labelBatch,
        studentsSynced: okCount,
        note: `${okCount} fetched · ${autoDiscontinuedCount} discontinued · ${errCount} error(s)`,
        status: hasPartial ? 'Partial' : 'Up to date',
        syncedAt: 'Just now',
      };

      await apiFetch('/api/sync-logs', {
        method: 'POST',
        body: JSON.stringify(newLog),
      });

      setSyncLogs((prev) => [newLog, ...prev]);

      showToast(
        autoDiscontinuedCount > 0
          ? `AKNU synced ${okCount} students (${autoDiscontinuedCount} flagged Discontinued)`
          : `AKNU portal sync completed for ${okCount} students`,
      );
      return { ...newLog, discontinuedCount: autoDiscontinuedCount };
    },
    [activeStudents, apiFetch, applyAknuFetchedStudent, hasPermission, results, showToast],
  );

  const runAknuSync = useCallback(
    async (course: string, batchFilter: string, which: string): Promise<SyncLogRecord> => {
      const targetStudents = activeStudents.filter((s) => {
        if (course !== 'All courses' && s.course !== course) return false;
        if (batchFilter !== 'All batches' && s.batch !== batchFilter) return false;
        if (which.includes('not fetched') && !s.lastSynced.includes('pending')) return false;
        return true;
      });

      const numericRegs = targetStudents
        .map((s) => s.regNo.trim())
        .filter((r) => /^\d{8,14}$/.test(r));

      if (numericRegs.length === 0) {
        const newLog: SyncLogRecord = {
          id: sanitizeId(`sync-${Date.now()}`),
          course,
          batch: batchFilter,
          studentsSynced: targetStudents.length,
          note: `${targetStudents.length} baseline record(s) verified (no 8–14 digit AKNU numbers)`,
          status: 'Up to date',
          syncedAt: 'Just now',
        };
        setSyncLogs((prev) => [newLog, ...prev]);
        showToast(`Verified ${targetStudents.length} records in filter`);
        return newLog;
      }

      return runSelectedAknuSync({
        regNos: numericRegs,
        regularRegNos: numericRegs,
        labelCourse: course,
        labelBatch: batchFilter,
      });
    },
    [activeStudents, runSelectedAknuSync, showToast],
  );

  const parseReadmissionOrder = useCallback(
    async (input: {
      fileName: string;
      mimeType: string;
      dataBase64: string;
      defaultAcademicYear?: string;
      mode?: 'offline-ollama' | 'offline-fast' | 'local';
    }): Promise<ParsedReadmissionOrder> => {
      if (!hasPermission('canEdit') && !hasPermission('canBulkUpload')) {
        const err = new Error('Edit or Bulk Upload permission is required to read university orders.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ order: ParsedReadmissionOrder }>('/api/readmissions/parse', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      return resp.order;
    },
    [apiFetch, hasPermission, showToast],
  );

  const applyReadmissionUpdates = useCallback(
    async (input: {
      orderNo: string;
      orderDate: string;
      academicYear: string;
      subject?: string;
      parserUsed?: string;
      entries?: SavedReadmissionOrderEntry[];
      sourceFile?: {
        fileName: string;
        mimeType: string;
        dataBase64: string;
      } | null;
      items: ReadmissionApplyItem[];
      corrections?: ReadmissionCorrectionInput[];
    }): Promise<{
      updatedCount: number;
      addedCount: number;
      historyAddedCount?: number;
      skippedDuplicateHistoryCount?: number;
      savedCorrectionsCount?: number;
      savedOrder?: SavedReadmissionOrder;
    }> => {
      if (!hasPermission('canEdit') && !hasPermission('canBulkUpload')) {
        const err = new Error('Edit or Bulk Upload permission is required to apply readmission updates.');
        showToast(err.message);
        throw err;
      }
      if (input.items.length === 0) {
        throw new Error('Select at least one student row to apply.');
      }

      const byId = new Map(students.map((s) => [s.id, s]));
      const byReg = new Map(students.map((s) => [cleanRegNoDigits(s.regNo), s]));
      const payloadStudents: StudentRecord[] = [];
      const syncStamp = `AKNU Readmission Order${input.orderNo ? ` (${input.orderNo})` : ''}${
        input.orderDate ? ` · ${input.orderDate}` : ''
      }`;

      for (const item of input.items) {
        const cleanReg = cleanRegNoDigits(item.regNo) || item.regNo.trim();
        const existing =
          (item.existingStudentId ? byId.get(item.existingStudentId) : undefined) ||
          byReg.get(cleanReg);

        const isTransferOut = item.transferStatus === 'Transferred Out';
        const effectiveCourse = item.course || existing?.course || '';
        const effectiveAy = item.readmittedAcademicYear || input.academicYear;
        const computedContinuing =
          !isTransferOut && effectiveAy && item.readmittedSemester
            ? computeContinuingBatch(
                effectiveCourse,
                effectiveAy,
                item.readmittedSemester,
                cleanReg,
              )?.continuingBatch || ''
            : '';
        const candidateContinuing =
          item.continuingBatch && item.continuingBatch !== item.originalBatch
            ? item.continuingBatch
            : computedContinuing || item.continuingBatch;
        const effectiveBatch = isTransferOut
          ? existing?.batch || item.originalBatch || item.continuingBatch
          : candidateContinuing || existing?.batch || item.originalBatch;

        const preservedOriginalBatch =
          existing?.originalBatch ||
          (existing && existing.batch !== effectiveBatch ? existing.batch : '') ||
          (item.originalBatch && item.originalBatch !== effectiveBatch ? item.originalBatch : '');

        if (existing) {
          const nextStudent: StudentRecord = {
            ...existing,
            course: item.course || existing.course,
            batch: effectiveBatch,
            originalBatch: preservedOriginalBatch || existing.originalBatch || '',
            status: item.targetStatus,
            discontinuedReason: isTransferOut
              ? `Transferred out on TC to ${item.transferCollege || 'another college'}${
                  item.orderNo ? ` (${item.orderNo})` : ''
                }`
              : item.targetStatus === 'Discontinued'
                ? existing.discontinuedReason || 'Discontinued'
                : '',
            discontinuedSemester: isTransferOut
              ? item.readmittedSemester || existing.discontinuedSemester || 0
              : item.targetStatus === 'Discontinued'
                ? existing.discontinuedSemester || 0
                : 0,
            breakOfStudyAvailed:
              !isTransferOut && Boolean(item.breakOfStudyYears || existing.breakOfStudyAvailed),
            statusManuallyEdited: true,
            readmissionOrderNo: item.orderNo || input.orderNo,
            readmissionDate: item.orderDate || input.orderDate,
            readmittedAcademicYear: item.readmittedAcademicYear || input.academicYear,
            readmittedSemester: item.readmittedSemester || 0,
            breakOfStudyYears: item.breakOfStudyYears || '',
            readmissionRemarks: item.readmissionRemarks || '',
            transferStatus: item.transferStatus,
            transferCollege: item.transferCollege || '',
            lastSynced: syncStamp,
          };
          nextStudent.flaggedIssue = deriveIssue(nextStudent);
          payloadStudents.push(nextStudent);
        } else {
          const id = sanitizeId(cleanReg || item.fullName);
          const created = buildStudentRecordDefaults({
            id,
            ownerId: user?.id,
            regNo: cleanReg,
            fullName: item.fullName.trim().replace(/\s+/g, ' '),
            course: item.course,
            batch: effectiveBatch,
            lastSynced: syncStamp,
            overrides: {
              status: item.targetStatus,
              originalBatch: preservedOriginalBatch,
              discontinuedReason: isTransferOut
                ? `Transferred out on TC to ${item.transferCollege || 'another college'}`
                : '',
              discontinuedSemester: isTransferOut ? item.readmittedSemester || 0 : 0,
              breakOfStudyAvailed: Boolean(item.breakOfStudyYears),
              statusManuallyEdited: true,
              readmissionOrderNo: item.orderNo || input.orderNo,
              readmissionDate: item.orderDate || input.orderDate,
              readmittedAcademicYear: item.readmittedAcademicYear || input.academicYear,
              readmittedSemester: item.readmittedSemester || 0,
              breakOfStudyYears: item.breakOfStudyYears || '',
              readmissionRemarks: item.readmissionRemarks || '',
              transferStatus: item.transferStatus,
              transferCollege: item.transferCollege || '',
            },
          });
          payloadStudents.push(created);
        }
      }

      const resp = await apiFetch<{
        updatedCount: number;
        addedCount: number;
        historyAddedCount?: number;
        skippedDuplicateHistoryCount?: number;
        savedCorrectionsCount?: number;
        students: StudentRecord[];
        savedOrder?: SavedReadmissionOrder;
      }>('/api/readmissions/apply', {
        method: 'POST',
        body: JSON.stringify({
          orderNo: input.orderNo,
          orderDate: input.orderDate,
          academicYear: input.academicYear,
          subject: input.subject || '',
          parserUsed: input.parserUsed || 'local-pdf',
          entries: input.entries || [],
          sourceFile: input.sourceFile || null,
          updates: payloadStudents,
          corrections: input.corrections || [],
        }),
      });

      const savedList = resp.students || payloadStudents;
      const savedById = new Map(savedList.map((s) => [s.id, s]));
      setStudents((prev) => {
        const updatedExisting = prev.map((s) => savedById.get(s.id) || s);
        const existingIds = new Set(prev.map((s) => s.id));
        const newlyAdded = savedList.filter((s) => !existingIds.has(s.id));
        return [...newlyAdded, ...updatedExisting];
      });

      if (resp.savedOrder) {
        setSavedReadmissionOrders((prev) => [resp.savedOrder!, ...prev.filter((o) => o.id !== resp.savedOrder!.id)]);
      }

      showToast(
        `Saved readmission order: ${resp.updatedCount} student(s) updated${
          resp.addedCount > 0 ? `, ${resp.addedCount} added` : ''
        }${resp.savedCorrectionsCount ? ` · ${resp.savedCorrectionsCount} correction(s) learned` : ''}`,
      );
      return {
        updatedCount: resp.updatedCount,
        addedCount: resp.addedCount,
        historyAddedCount: resp.historyAddedCount,
        skippedDuplicateHistoryCount: resp.skippedDuplicateHistoryCount,
        savedCorrectionsCount: resp.savedCorrectionsCount,
        savedOrder: resp.savedOrder,
      };
    },
    [apiFetch, hasPermission, showToast, students, user?.id],
  );

  const refreshReadmissionOrders = useCallback(async () => {
    const resp = await apiFetch<{ orders: SavedReadmissionOrder[] }>('/api/readmissions/orders');
    setSavedReadmissionOrders(resp.orders || []);
  }, [apiFetch]);

  const fetchReadmissionOrderFile = useCallback(
    async (orderId: string): Promise<{ blob: Blob; mimeType: string; fileName: string }> => {
      const token = tokenRef.current;
      const res = await fetch(`/api/readmissions/orders/${encodeURIComponent(orderId)}/file`, {
        method: 'GET',
        credentials: 'same-origin',
        headers: {
          'X-Requested-With': 'RGIL-Portal',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
      if (res.status === 401 && (token || hasSessionRef.current)) {
        clearClientSession();
        throw new Error('Session expired. Please sign in again.');
      }
      if (!res.ok) {
        let errMsg = `Could not load order copy (HTTP ${res.status})`;
        try {
          const j = (await res.json()) as { error?: string };
          if (j.error) errMsg = j.error;
        } catch {
          // ignore
        }
        throw new Error(errMsg);
      }
      const blob = await res.blob();
      const mimeType = res.headers.get('Content-Type') || blob.type || 'application/octet-stream';
      const cd = res.headers.get('Content-Disposition') || '';
      const nameMatch = /filename="([^"]+)"/i.exec(cd);
      const fileName = nameMatch ? nameMatch[1] : `readmission-order-${orderId}`;
      return { blob, mimeType, fileName };
    },
    [clearClientSession],
  );

  const deleteSavedReadmissionOrder = useCallback(
    async (orderId: string) => {
      if (!hasPermission('canDelete')) {
        const err = new Error('Delete permission is required to remove saved university orders.');
        showToast(err.message);
        throw err;
      }
      await apiFetch(`/api/readmissions/orders/${encodeURIComponent(orderId)}`, {
        method: 'DELETE',
      });
      setSavedReadmissionOrders((prev) => prev.filter((o) => o.id !== orderId));
      showToast('Removed saved readmission order from archive.');
    },
    [apiFetch, hasPermission, showToast],
  );

  const fetchStudentReadmissionHistory = useCallback(
    async (studentId: string): Promise<ReadmissionHistoryRecord[]> => {
      if (!studentId) return [];
      const resp = await apiFetch<{ history: ReadmissionHistoryRecord[] }>(
        `/api/students/${encodeURIComponent(studentId)}/readmission-history`,
      );
      return resp.history || [];
    },
    [apiFetch],
  );

  const fetchReadmissionCorrections = useCallback(async (): Promise<ReadmissionCorrectionRecord[]> => {
    const resp = await apiFetch<{ corrections: ReadmissionCorrectionRecord[] }>(
      '/api/readmissions/corrections',
    );
    return resp.corrections || [];
  }, [apiFetch]);

  const deleteReadmissionCorrection = useCallback(
    async (id: string) => {
      await apiFetch(`/api/readmissions/corrections/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      showToast('Removed saved correction pattern.');
    },
    [apiFetch, showToast],
  );

  const fileToBase64 = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = typeof reader.result === 'string' ? reader.result : '';
        const commaIdx = res.indexOf(',');
        resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
      };
      reader.onerror = () => reject(new Error(`Unable to read file "${file.name}".`));
      reader.readAsDataURL(file);
    });

  const bulkUploadStudentPhotos = useCallback(
    async (
      files: File[],
      onProgress?: (done: number, total: number) => void,
    ): Promise<BulkPhotoUploadResult> => {
      if (!hasPermission('canBulkUpload') && !hasPermission('canEdit')) {
        const err = new Error('You do not have permission to upload student photographs.');
        showToast(err.message);
        throw err;
      }

      const matched: BulkPhotoMatchedItem[] = [];
      const unmatched: BulkPhotoUnmatchedItem[] = [];
      const invalid: BulkPhotoInvalidItem[] = [];

      const BATCH_SIZE = 10;
      const total = files.length;
      let processed = 0;
      const photoUrlByStudentId = new Map<string, string>();

      for (let i = 0; i < files.length; i += BATCH_SIZE) {
        const slice = files.slice(i, i + BATCH_SIZE);
        const payloadPhotos: Array<{ fileName: string; dataBase64: string }> = [];

        for (const f of slice) {
          if (f.size > 5 * 1024 * 1024) {
            invalid.push({
              fileName: f.name,
              reason: 'File exceeds the 5 MB limit per photograph.',
            });
            continue;
          }
          try {
            const dataBase64 = await fileToBase64(f);
            payloadPhotos.push({ fileName: f.name, dataBase64 });
          } catch {
            invalid.push({ fileName: f.name, reason: 'Could not read image file.' });
          }
        }

        if (payloadPhotos.length > 0) {
          const resp = await apiFetch<BulkPhotoUploadResult>('/api/students/photos/bulk', {
            method: 'POST',
            body: JSON.stringify({ photos: payloadPhotos }),
          });
          for (const m of resp.matched || []) {
            matched.push(m);
            photoUrlByStudentId.set(m.studentId, m.photoUrl);
          }
          for (const u of resp.unmatched || []) unmatched.push(u);
          for (const inv of resp.invalid || []) invalid.push(inv);
        }

        processed = Math.min(total, i + slice.length);
        onProgress?.(processed, total);
      }

      if (photoUrlByStudentId.size > 0) {
        setStudents((prev) =>
          prev.map((s) => {
            const url = photoUrlByStudentId.get(s.id);
            return url ? { ...s, passportPhotoUrl: url } : s;
          }),
        );
        showToast(
          `Uploaded ${matched.length} student photo${matched.length === 1 ? '' : 's'}${
            unmatched.length > 0 ? ` (${unmatched.length} unmatched)` : ''
          }.`,
        );
      } else {
        showToast('No photos matched an active student Register Number.');
      }

      return { matched, unmatched, invalid };
    },
    [apiFetch, hasPermission, showToast],
  );

  const uploadStudentPhoto = useCallback(
    async (studentId: string, file: File): Promise<string> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('You do not have permission to edit student photographs.');
        showToast(err.message);
        throw err;
      }
      if (file.size > 5 * 1024 * 1024) {
        throw new Error('Photograph must be 5 MB or smaller.');
      }
      const dataBase64 = await fileToBase64(file);
      const resp = await apiFetch<{ studentId: string; photoUrl: string }>(
        `/api/students/${encodeURIComponent(studentId)}/photo`,
        {
          method: 'PUT',
          body: JSON.stringify({ fileName: file.name, dataBase64 }),
        },
      );
      setStudents((prev) =>
        prev.map((s) =>
          s.id === studentId || s.id === resp.studentId
            ? { ...s, passportPhotoUrl: resp.photoUrl }
            : s,
        ),
      );
      showToast('Student photograph updated.');
      return resp.photoUrl;
    },
    [apiFetch, hasPermission, showToast],
  );

  const deleteStudentPhoto = useCallback(
    async (studentId: string): Promise<void> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('You do not have permission to edit student photographs.');
        showToast(err.message);
        throw err;
      }
      await apiFetch(`/api/students/${encodeURIComponent(studentId)}/photo`, {
        method: 'DELETE',
      });
      setStudents((prev) =>
        prev.map((s) => (s.id === studentId ? { ...s, passportPhotoUrl: '' } : s)),
      );
      showToast('Student photograph removed.');
    },
    [apiFetch, hasPermission, showToast],
  );

  const refreshExamSchedules = useCallback(async () => {
    const resp = await apiFetch<{ exams: ExamScheduleRecord[] }>('/api/exams');
    setExamSchedules(resp.exams || []);
  }, [apiFetch]);

  const getCachedNotificationCandidates = useCallback(
    (
      notificationId: string,
      options?: { includeHidden?: boolean },
    ): ExamNotificationCandidatesResponse | null => {
      if (!notificationId) return null;
      const cacheKey = `${notificationId}:${options?.includeHidden ? '1' : '0'}`;
      return candidatesCacheRef.current.get(cacheKey) ?? null;
    },
    [],
  );

  const invalidateNotificationCandidatesCache = useCallback((notificationId?: string) => {
    if (notificationId) {
      candidatesCacheRef.current.delete(`${notificationId}:0`);
      candidatesCacheRef.current.delete(`${notificationId}:1`);
      return;
    }
    candidatesCacheRef.current.clear();
  }, []);

  const setCachedNotificationCandidates = useCallback(
    (
      notificationId: string,
      payload: ExamNotificationCandidatesResponse,
      includeHidden = false,
    ) => {
      if (!notificationId || !payload) return;
      candidatesCacheRef.current.set(`${notificationId}:${includeHidden ? '1' : '0'}`, payload);
    },
    [],
  );

  const fetchExamFeeDiagnostics = useCallback(async (): Promise<ExamFeePushDiagnostics | null> => {
    try {
      const resp = await apiFetch<{ ok?: boolean } & ExamFeePushDiagnostics>(
        '/api/exam-fees/diagnostics',
      );
      const diag: ExamFeePushDiagnostics = {
        lastPushMs: resp.lastPushMs ?? null,
        avgPushMs: resp.avgPushMs ?? null,
        p95PushMs: resp.p95PushMs ?? null,
        sampleCount: Number(resp.sampleCount || 0),
        lastPushAt: resp.lastPushAt ?? null,
        lastPushItems: Number(resp.lastPushItems || 0),
      };
      setExamFeeDiagnostics(diag);
      return diag;
    } catch {
      return null;
    }
  }, [apiFetch]);

  const refreshExamFees = useCallback(async () => {
    try {
      const resp = await apiFetch<{ items: ExamFeeRecord[]; lastSynced?: string | null }>('/api/exam-fees');
      setExamFees(resp.items || []);
      setExamFeesLastSynced(resp.lastSynced ?? null);
      setLiveLastSyncedAt(new Date().toISOString());
      setExamFeesError(null);
      invalidateNotificationCandidatesCache();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to load exam fee records.';
      setExamFeesError(msg);
      throw err;
    }
  }, [apiFetch, invalidateNotificationCandidatesCache]);
  refreshExamFeesRef.current = refreshExamFees;

  const fetchExamFeesLedger = useCallback(
    async (
      includeDeleted = false,
    ): Promise<{ items: ExamFeeRecord[]; deletedCount: number; lastSynced: string | null }> => {
      const qs = includeDeleted ? '?include_deleted=1' : '';
      const resp = await apiFetch<{
        items: ExamFeeRecord[];
        deletedCount?: number;
        lastSynced?: string | null;
      }>(`/api/exam-fees${qs}`);
      if (!includeDeleted) {
        setExamFees(resp.items || []);
      }
      setExamFeesLastSynced(resp.lastSynced ?? null);
      setLiveLastSyncedAt(new Date().toISOString());
      setExamFeesError(null);
      return {
        items: resp.items || [],
        deletedCount: Number(resp.deletedCount || 0),
        lastSynced: resp.lastSynced ?? null,
      };
    },
    [apiFetch],
  );

  const previewDeleteExamFees = useCallback(
    async (ids: string[]): Promise<ExamFeeDeletePreview> => {
      if (!hasPermission('canDelete') && !hasPermission('canEdit')) {
        const err = new Error('Delete or Edit permission is required to delete fee receipts.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ preview: ExamFeeDeletePreview }>(
        '/api/exam-fees/delete-preview',
        {
          method: 'POST',
          body: JSON.stringify({ ids }),
        },
      );
      return resp.preview;
    },
    [apiFetch, hasPermission, showToast],
  );

  const softDeleteExamFee = useCallback(
    async (input: {
      id: string;
      reason: string;
      confirmReceiptNo?: string;
      confirmText?: string;
    }): Promise<ExamFeeDeleteResult> => {
      if (!hasPermission('canDelete') && !hasPermission('canEdit')) {
        const err = new Error('Delete or Edit permission is required to delete fee receipts.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<ExamFeeDeleteResult>(
        `/api/exam-fees/${encodeURIComponent(input.id)}/soft-delete`,
        {
          method: 'POST',
          body: JSON.stringify({
            reason: input.reason,
            confirmReceiptNo: input.confirmReceiptNo,
            confirmText: input.confirmText,
          }),
        },
      );
      await refreshExamFees().catch(() => {});
      const voidNote =
        resp.voidedAcknowledgements.length > 0
          ? ` (${resp.voidedAcknowledgements.length} acknowledgement(s) voided)`
          : '';
      showToast(`Deleted fee receipt${voidNote}.`);
      return resp;
    },
    [apiFetch, hasPermission, refreshExamFees, showToast],
  );

  const bulkSoftDeleteExamFees = useCallback(
    async (input: {
      ids: string[];
      reason: string;
      confirmReceiptNo?: string;
      confirmText?: string;
    }): Promise<ExamFeeDeleteResult> => {
      if (!hasPermission('canDelete') && !hasPermission('canEdit')) {
        const err = new Error('Delete or Edit permission is required to delete fee receipts.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<ExamFeeDeleteResult>('/api/exam-fees/bulk-soft-delete', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      await refreshExamFees().catch(() => {});
      const voidNote =
        resp.voidedAcknowledgements.length > 0
          ? ` · ${resp.voidedAcknowledgements.length} acknowledgement(s) voided`
          : '';
      showToast(`Deleted ${resp.deletedCount} fee receipt(s)${voidNote}.`);
      return resp;
    },
    [apiFetch, hasPermission, refreshExamFees, showToast],
  );

  const restoreExamFee = useCallback(
    async (input: { id: string; reason: string }): Promise<ExamFeeRestoreResult> => {
      if (!hasPermission('canDelete') && !hasPermission('canEdit')) {
        const err = new Error('Delete or Edit permission is required to restore fee receipts.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<ExamFeeRestoreResult>(
        `/api/exam-fees/${encodeURIComponent(input.id)}/restore`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: input.reason }),
        },
      );
      await refreshExamFees().catch(() => {});
      showToast(`Restored receipt ${resp.receiptNo || resp.restoredId}.`);
      return resp;
    },
    [apiFetch, hasPermission, refreshExamFees, showToast],
  );

  const parseExamTimetable = useCallback(
    async (input: {
      fileName: string;
      mimeType: string;
      dataBase64: string;
    }): Promise<ParsedTimetableResponse> => {
      return apiFetch<ParsedTimetableResponse>('/api/exams/parse-timetable', {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },
    [apiFetch],
  );

  const saveExamSchedules = useCallback(
    async (input: {
      schedules: Array<{
        existingExamId?: string;
        replaceExisting?: boolean;
        revisionNote?: string;
        title?: string;
        course: string;
        batch: string;
        semester: number;
        academicYear?: string;
        examSession?: string;
        examTime?: string;
        regulationWef?: string;
        timetableDate?: string;
        firstExamDate?: string;
        lastExamDate: string;
        resultDeclarationDate?: string;
        papers?: ExamPaperSlot[];
        notes?: string;
      }>;
      sourceFile?: { fileName: string; mimeType: string; dataBase64: string } | null;
    }): Promise<ExamScheduleRecord[]> => {
      if (!hasPermission('canAdd') && !hasPermission('canEdit') && !hasPermission('canBulkUpload')) {
        const err = new Error('You do not have permission to save examination schedules.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{
        exams: ExamScheduleRecord[];
        createdCount?: number;
        revisedCount?: number;
      }>('/api/exams', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      const saved = resp.exams || [];
      setExamSchedules((prev) => {
        const byId = new Map(prev.map((e) => [e.id, e]));
        for (const item of saved) byId.set(item.id, item);
        return Array.from(byId.values()).sort((a, b) =>
          b.lastExamDate.localeCompare(a.lastExamDate),
        );
      });
      const rev = resp.revisedCount || 0;
      const crt = resp.createdCount || 0;
      if (rev > 0 && crt > 0) {
        showToast(`Saved ${crt} new and updated ${rev} revised examination schedule(s).`);
      } else if (rev > 0) {
        showToast(`Updated ${rev} revised examination timetable${rev === 1 ? '' : 's'} in place.`);
      } else {
        showToast(`Saved ${saved.length} examination schedule${saved.length === 1 ? '' : 's'}.`);
      }
      return saved;
    },
    [apiFetch, hasPermission, showToast],
  );

  const syncExamsFromStoredResults = useCallback(async (): Promise<{ linkedCount: number }> => {
    if (!hasPermission('canEdit') && !hasPermission('canAknuSync') && !hasPermission('canBulkUpload')) {
      const err = new Error('Edit, AKNU Sync, or Bulk Upload permission is required.');
      showToast(err.message);
      throw err;
    }
    const resp = await apiFetch<{ linkedCount: number; exams: ExamScheduleRecord[] }>(
      '/api/exams/sync-from-results',
      { method: 'POST' },
    );
    setExamSchedules(resp.exams || []);
    if (resp.linkedCount > 0) {
      showToast(
        `Recognized stored results for ${resp.linkedCount} examination schedule${
          resp.linkedCount === 1 ? '' : 's'
        } and calculated turnaround days.`,
      );
    } else {
      showToast('All uploaded timetables are already up to date with stored results.');
    }
    return { linkedCount: resp.linkedCount || 0 };
  }, [apiFetch, hasPermission, showToast]);

  const updateExamSchedule = useCallback(
    async (
      examId: string,
      patch: Partial<{
        title: string;
        course: string;
        batch: string;
        semester: number;
        academicYear: string;
        examSession: string;
        examTime: string;
        regulationWef: string;
        firstExamDate: string;
        lastExamDate: string;
        resultDeclarationDate: string;
        papers: ExamPaperSlot[];
        notes: string;
      }>,
    ): Promise<ExamScheduleRecord> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('You do not have permission to update examination schedules.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ exam: ExamScheduleRecord }>(
        `/api/exams/${encodeURIComponent(examId)}`,
        {
          method: 'PUT',
          body: JSON.stringify(patch),
        },
      );
      setExamSchedules((prev) => prev.map((e) => (e.id === examId ? resp.exam : e)));
      showToast(
        resp.exam.daysToResult !== null
          ? `Result date saved (${resp.exam.daysToResult} days after last exam).`
          : 'Examination schedule updated.',
      );
      return resp.exam;
    },
    [apiFetch, hasPermission, showToast],
  );

  const deleteExamSchedule = useCallback(
    async (examId: string): Promise<void> => {
      if (!hasPermission('canDelete') && !hasPermission('canEdit')) {
        const err = new Error('You do not have permission to delete examination schedules.');
        showToast(err.message);
        throw err;
      }
      await apiFetch(`/api/exams/${encodeURIComponent(examId)}`, { method: 'DELETE' });
      setExamSchedules((prev) => prev.filter((e) => e.id !== examId));
      showToast('Examination schedule deleted.');
    },
    [apiFetch, hasPermission, showToast],
  );

  const fetchExamTimetableFile = useCallback(
    async (examId: string): Promise<{ blob: Blob; mimeType: string; fileName: string }> => {
      const token = tokenRef.current;
      const res = await fetch(`/api/exams/${encodeURIComponent(examId)}/file`, {
        credentials: 'same-origin',
        headers: {
          'X-Requested-With': 'RGIL-Portal',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errJson.error || 'Unable to download timetable file.');
      }
      const blob = await res.blob();
      const mimeType = res.headers.get('Content-Type') || blob.type || 'application/pdf';
      const disp = res.headers.get('Content-Disposition') || '';
      const fnMatch = /filename="?([^"]+)"?/i.exec(disp);
      const fileName = fnMatch ? fnMatch[1] : `exam-timetable-${examId}.pdf`;
      return { blob, mimeType, fileName };
    },
    [],
  );

  const refreshExamNotifications = useCallback(async () => {
    const resp = await apiFetch<{ notifications: ExamNotificationRecord[] }>('/api/exam-notifications');
    setExamNotifications(resp.notifications || []);
  }, [apiFetch]);

  const refreshDeletedExamNotifications = useCallback(async () => {
    const resp = await apiFetch<{ notifications: ExamNotificationRecord[] }>(
      '/api/exam-notifications?filter=deleted',
    );
    setDeletedExamNotifications(resp.notifications || []);
  }, [apiFetch]);

  const refreshBatchSemesterProgress = useCallback(async (): Promise<
    BatchSemesterProgressRecord[]
  > => {
    const resp = await apiFetch<{ batchSemesters: BatchSemesterProgressRecord[] }>(
      '/api/batch-semesters',
    );
    const list = resp.batchSemesters || [];
    setBatchSemesterProgress(list);
    return list;
  }, [apiFetch]);

  const updateBatchSemesterProgress = useCallback(
    async (
      id: string,
      input: {
        currentSemester: number;
        additionalSemesters?: number[];
        confirmed?: boolean;
        reason?: string;
      },
    ): Promise<BatchSemesterProgressRecord> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to update batch semester progress.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{
        batchSemester: BatchSemesterProgressRecord;
        batchSemesters: BatchSemesterProgressRecord[];
      }>(`/api/batch-semesters/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(input),
      });
      setBatchSemesterProgress(resp.batchSemesters || []);
      showToast(
        resp.batchSemester.currentSemester === 0
          ? `Marked ${resp.batchSemester.batch} as Completed alumni.`
          : `Updated ${resp.batchSemester.batch} to Semester ${resp.batchSemester.currentSemester}.`,
      );
      return resp.batchSemester;
    },
    [apiFetch, hasPermission, showToast],
  );

  const confirmAllBatchSemesters = useCallback(
    async (reason?: string): Promise<number> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to confirm batch semesters.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{
        confirmedCount: number;
        batchSemesters: BatchSemesterProgressRecord[];
      }>('/api/batch-semesters/confirm-all', {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
      setBatchSemesterProgress(resp.batchSemesters || []);
      showToast(
        resp.confirmedCount > 0
          ? `Confirmed ${resp.confirmedCount} batch semester entry(ies).`
          : 'All batches are already confirmed.',
      );
      return resp.confirmedCount || 0;
    },
    [apiFetch, hasPermission, showToast],
  );

  const refreshPaperCatalog = useCallback(async () => {
    const resp = await apiFetch<{ catalog: PaperCatalogRecord[] }>('/api/paper-catalog');
    setPaperCatalog(resp.catalog || []);
  }, [apiFetch]);

  const updatePaperCatalogItem = useCallback(
    async (
      id: string,
      patch: { paperName?: string; reason?: string },
    ): Promise<PaperCatalogRecord> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to modify paper catalog settings.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ paper: PaperCatalogRecord }>(
        `/api/paper-catalog/${encodeURIComponent(id)}`,
        { method: 'PATCH', body: JSON.stringify(patch) },
      );
      setPaperCatalog((prev) => prev.map((p) => (p.id === id ? resp.paper : p)));
      showToast(`Updated ${resp.paper.paperCode} settings.`);
      return resp.paper;
    },
    [apiFetch, hasPermission, showToast],
  );

  const parseNotificationPdf = useCallback(
    async (input: {
      fileName: string;
      mimeType: string;
      dataBase64: string;
      useLlm?: boolean;
    }): Promise<NotificationPdfParseResult> => {
      if (!hasPermission('canAdd') && !hasPermission('canEdit') && !hasPermission('canBulkUpload')) {
        const err = new Error('Add or Edit permission is required to parse notification PDFs.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ parsed: NotificationPdfParseResult }>(
        '/api/exam-notifications/parse-pdf',
        { method: 'POST', body: JSON.stringify(input) },
      );
      return resp.parsed;
    },
    [apiFetch, hasPermission, showToast],
  );

  const previewExamNotification = useCallback(
    async (input: {
      semestersByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
      extraSupplementaryByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
      lastChanceRules?: LastChanceRule[];
      sessionLabel?: string;
      examStartDate?: string;
    }): Promise<ExamNotificationPreviewResponse> => {
      const resp = await apiFetch<{
        preview: ExamNotificationPreviewResponse;
        batchSemesters?: BatchSemesterProgressRecord[];
      }>('/api/exam-notifications/preview', { method: 'POST', body: JSON.stringify(input) });
      if (Array.isArray(resp.batchSemesters)) {
        setBatchSemesterProgress(resp.batchSemesters);
      }
      return resp.preview;
    },
    [apiFetch],
  );

  const createExamNotification = useCallback(
    async (input: {
      reference?: string;
      title: string;
      sessionLabel?: string;
      semestersByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
      extraSupplementaryByProgramme?: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
      optionalPapersByTarget?: Record<string, string>;
      confirmOptionalPapers?: boolean;
      maxArrearYears?: number;
      maxArrearAttempts?: number;
      applyFrom?: string;
      startDate?: string;
      lastDateNoFine?: string;
      lastDateWithFine?: string;
      examStartDate?: string;
      status?: ExamNotificationStatus;
      sourceFile?: { fileName: string; mimeType: string; dataBase64: string } | null;
      extractedText?: string;
      confirmAutoDetectedSemesters?: boolean;
      universityFeeSchedule?: UniversityFeeSchedule | null;
      lastChanceRules?: LastChanceRule[];
      feeSchedule?: {
        regularFeePerSemester: number;
        supplementaryTier1Fee: number;
        supplementaryTier2Fee: number;
        supplementaryTier3PlusFee: number;
        supplementarySeminarFlatFee: number;
        improvementFee?: number | null;
        otherFees?: ExamOtherFeeItem[];
        lateFeeTiers?: ExamLateFeeTier[];
      };
    }): Promise<ExamNotificationRecord> => {
      if (!hasPermission('canAdd') && !hasPermission('canEdit') && !hasPermission('canBulkUpload')) {
        const err = new Error('Add or Edit permission is required to create exam notifications.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ notification: ExamNotificationRecord }>('/api/exam-notifications', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      setExamNotifications((prev) => [resp.notification, ...prev]);
      if (input.confirmAutoDetectedSemesters) {
        void refreshBatchSemesterProgress().catch(() => {});
      }
      showToast(`Created notification "${resp.notification.title}".`);
      return resp.notification;
    },
    [apiFetch, hasPermission, refreshBatchSemesterProgress, showToast],
  );

  const updateExamNotification = useCallback(
    async (
      id: string,
      input: Partial<{
        reference: string;
        title: string;
        sessionLabel: string;
        semestersByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
        extraSupplementaryByProgramme: { LLB: number[]; BALLB: number[]; BBALLB?: number[] };
        optionalPapersByTarget: Record<string, string>;
        confirmOptionalPapers: boolean;
        confirmVoidAcknowledgements: boolean;
        reissueAfterVoid: boolean;
        reason: string;
        maxArrearYears: number;
        maxArrearAttempts: number;
        applyFrom: string;
        startDate: string;
        lastDateNoFine: string;
        lastDateWithFine: string;
        examStartDate: string;
        sourceFile: { fileName: string; mimeType: string; dataBase64: string } | null;
        clearAttachment: boolean;
        extractedText: string;
        universityFeeSchedule: UniversityFeeSchedule | null;
        lastChanceRules: LastChanceRule[];
      }>,
    ): Promise<ExamNotificationRecord> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to update exam notifications.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ notification: ExamNotificationRecord }>(
        `/api/exam-notifications/${encodeURIComponent(id)}`,
        { method: 'PUT', body: JSON.stringify(input) },
      );
      setExamNotifications((prev) => prev.map((n) => (n.id === id ? resp.notification : n)));
      invalidateNotificationCandidatesCache(id);
      showToast(`Updated notification "${resp.notification.title}".`);
      return resp.notification;
    },
    [apiFetch, hasPermission, invalidateNotificationCandidatesCache, showToast],
  );

  const updateNotificationOptionalPapers = useCallback(
    async (
      id: string,
      input: {
        optionalPapersByTarget: Record<string, string>;
        confirmOptionalPapers?: boolean;
        confirmVoidAcknowledgements?: boolean;
        reissueAfterVoid?: boolean;
        reason?: string;
      },
    ) => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to update optional papers.');
        showToast(err.message);
        throw err;
      }
      const token = tokenRef.current;
      const res = await fetch(
        `/api/exam-notifications/${encodeURIComponent(id)}/optional-papers`,
        {
          method: 'PUT',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'RGIL-Portal',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(input),
        },
      );
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.status === 409 && json.requiresVoidAndReissue) {
        return {
          ok: false as const,
          requiresVoidAndReissue: true as const,
          affectedCount: Number(json.affectedCount) || 0,
          affectedStudents: (json.affectedStudents as Array<{
            studentId: string;
            rollNo: string;
            acknowledgementNo: string;
          }>) || [],
          error: String(json.error || 'Void & reissue confirmation required.'),
        };
      }
      if (!res.ok || json.ok === false) {
        throw new Error(String(json.error || `Request failed (HTTP ${res.status})`));
      }
      const updatedNotif = json.notification as ExamNotificationRecord;
      setExamNotifications((prev) => prev.map((n) => (n.id === id ? updatedNotif : n)));
      invalidateNotificationCandidatesCache(id);
      showToast(
        Number(json.voidedCount) > 0
          ? `Optional papers updated (voided ${json.voidedCount} & reissued ${json.reissuedCount} ack).`
          : 'Session optional papers saved.',
      );
      return json as unknown as {
        ok: true;
        notification: ExamNotificationRecord;
        voidedCount: number;
        reissuedCount: number;
      } & ExamNotificationCandidatesResponse;
    },
    [hasPermission, invalidateNotificationCandidatesCache, showToast],
  );

  const previewReconcileNotification = useCallback(
    async (notificationId: string): Promise<ReconcilePreviewResult> => {
      const resp = await apiFetch<{ preview: ReconcilePreviewResult }>(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/reconcile-preview`,
      );
      return resp.preview;
    },
    [apiFetch],
  );

  const reconcileNotificationPayments = useCallback(
    async (
      notificationId: string,
      reason?: string,
    ): Promise<
      ExamNotificationCandidatesResponse & {
        batchId?: string | null;
        preview?: ReconcilePreviewResult;
      }
    > => {
      if (!hasPermission('canEdit') && !hasPermission('canAdd')) {
        const err = new Error('Add or Edit permission is required to reconcile fee receipts.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<
        ExamNotificationCandidatesResponse & {
          batchId?: string | null;
          preview?: ReconcilePreviewResult;
        }
      >(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/reconcile-payments`,
        {
          method: 'POST',
          body: JSON.stringify({ reason }),
        },
      );
      setCachedNotificationCandidates(notificationId, resp, false);
      void refreshExamFees().catch(() => {});
      showToast(
        resp.batchId
          ? 'Reconciled fee counter receipts with candidate dues.'
          : 'No changes needed — allocations are already up to date.',
      );
      return resp;
    },
    [apiFetch, hasPermission, refreshExamFees, setCachedNotificationCandidates, showToast],
  );

  const previewReconcileAllOpen = useCallback(async (): Promise<
    ReconcilePreviewResult & { byNotification: ReconcilePreviewResult[] }
  > => {
    const resp = await apiFetch<{
      preview: ReconcilePreviewResult & { byNotification: ReconcilePreviewResult[] };
    }>('/api/exam-notifications/reconcile-preview-all');
    return resp.preview;
  }, [apiFetch]);

  const reconcileAllOpenNotifications = useCallback(
    async (
      reason?: string,
    ): Promise<{
      batchIds: string[];
      results: Array<{ notificationId: string; notificationTitle: string; batchId: string | null }>;
      preview: ReconcilePreviewResult & { byNotification: ReconcilePreviewResult[] };
    }> => {
      if (!hasPermission('canEdit') && !hasPermission('canAdd')) {
        const err = new Error('Add or Edit permission is required to reconcile fee receipts.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{
        batchIds: string[];
        results: Array<{ notificationId: string; notificationTitle: string; batchId: string | null }>;
        preview: ReconcilePreviewResult & { byNotification: ReconcilePreviewResult[] };
      }>('/api/exam-notifications/reconcile-apply-all', {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
      invalidateNotificationCandidatesCache();
      void refreshExamFees().catch(() => {});
      showToast(
        resp.batchIds.length > 0
          ? `Reconciled receipts across ${resp.batchIds.length} open notification(s).`
          : 'No changes needed across open notifications.',
      );
      return resp;
    },
    [apiFetch, hasPermission, invalidateNotificationCandidatesCache, refreshExamFees, showToast],
  );

  const recalculateCandidateAllocations = useCallback(
    async (
      notificationId: string,
      studentId: string,
    ): Promise<ExamNotificationCandidatesResponse> => {
      if (!hasPermission('canEdit') && !hasPermission('canAdd')) {
        const err = new Error('Add or Edit permission is required to recalculate allocations.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<ExamNotificationCandidatesResponse>(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/candidates/${encodeURIComponent(studentId)}/recalculate-allocations`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      setCachedNotificationCandidates(notificationId, resp, false);
      void refreshExamFees().catch(() => {});
      showToast('Recalculated allocations for candidate.');
      return resp;
    },
    [apiFetch, hasPermission, refreshExamFees, setCachedNotificationCandidates, showToast],
  );

  const confirmExamFeeAllocation = useCallback(
    async (
      allocationId: string,
      reason?: string,
    ): Promise<{ allocation: Record<string, unknown> } & ExamNotificationCandidatesResponse> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to confirm fee allocations.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<
        { allocation: Record<string, unknown> } & ExamNotificationCandidatesResponse
      >(`/api/exam-fee-allocations/${encodeURIComponent(allocationId)}/confirm`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
      if (resp.notification?.id) {
        setCachedNotificationCandidates(resp.notification.id, resp, false);
      } else {
        invalidateNotificationCandidatesCache();
      }
      void refreshExamFees().catch(() => {});
      showToast('Allocation confirmed.');
      return resp;
    },
    [
      apiFetch,
      hasPermission,
      invalidateNotificationCandidatesCache,
      refreshExamFees,
      setCachedNotificationCandidates,
      showToast,
    ],
  );

  const changeAllocationSemester = useCallback(
    async (
      allocationId: string,
      targetRegistrationId: string,
      reason?: string,
    ): Promise<{ allocation: Record<string, unknown> } & ExamNotificationCandidatesResponse> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to change allocation semester.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<
        { allocation: Record<string, unknown> } & ExamNotificationCandidatesResponse
      >(`/api/exam-fee-allocations/${encodeURIComponent(allocationId)}/change-semester`, {
        method: 'POST',
        body: JSON.stringify({ targetRegistrationId, reason }),
      });
      if (resp.notification?.id) {
        setCachedNotificationCandidates(resp.notification.id, resp, false);
      } else {
        invalidateNotificationCandidatesCache();
      }
      void refreshExamFees().catch(() => {});
      showToast('Updated allocation semester.');
      return resp;
    },
    [
      apiFetch,
      hasPermission,
      invalidateNotificationCandidatesCache,
      refreshExamFees,
      setCachedNotificationCandidates,
      showToast,
    ],
  );

  const applyCrossTypeSurplusSuggestion = useCallback(
    async (
      notificationId: string,
      studentId: string,
      input: { sourceFeeId: string; targetRegistrationId: string; amount?: number; reason?: string },
    ): Promise<
      {
        allocation: Record<string, unknown>;
        registrationStatus: string;
        feePaid: number;
      } & ExamNotificationCandidatesResponse
    > => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to apply surplus balance.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<
        {
          allocation: Record<string, unknown>;
          registrationStatus: string;
          feePaid: number;
        } & ExamNotificationCandidatesResponse
      >(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/candidates/${encodeURIComponent(studentId)}/apply-surplus`,
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      );
      setCachedNotificationCandidates(notificationId, resp, false);
      void refreshExamFees().catch(() => {});
      showToast('Applied surplus receipt balance to remaining component.');
      return resp;
    },
    [apiFetch, hasPermission, refreshExamFees, setCachedNotificationCandidates, showToast],
  );

  const undoReconcileBatch = useCallback(
    async (
      batchId: string,
      reason?: string,
    ): Promise<{ batchId: string; notificationId: string; restoredCount: number }> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to undo a reconcile batch.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{
        batchId: string;
        notificationId: string;
        restoredCount: number;
      }>(`/api/exam-fee-allocations/reconcile-batches/${encodeURIComponent(batchId)}/undo`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
      void refreshExamFees().catch(() => {});
      showToast(`Undid last reconcile (${resp.restoredCount} change(s) reverted).`);
      return resp;
    },
    [apiFetch, hasPermission, refreshExamFees, showToast],
  );

  const fetchFeeAllocationTargets = useCallback(
    async (params: {
      studentId?: string;
      rollNo?: string;
    }): Promise<FeeAllocationTargetOption[]> => {
      const qs = new URLSearchParams();
      if (params.studentId) qs.set('studentId', params.studentId);
      if (params.rollNo) qs.set('rollNo', params.rollNo);
      const resp = await apiFetch<{ targets: FeeAllocationTargetOption[] }>(
        `/api/exam-fee-allocations/targets?${qs.toString()}`,
      );
      return resp.targets || [];
    },
    [apiFetch],
  );

  const attachExamFeeAllocation = useCallback(
    async (input: {
      examFeeId: string;
      registrationId: string;
      amount?: number;
      reason: string;
      confirmClosedAdjustment?: boolean;
    }): Promise<{ feePaid: number; registrationStatus: string }> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to attach exam fee receipts.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ feePaid: number; registrationStatus: string }>(
        '/api/exam-fee-allocations/attach',
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      );
      await refreshExamFees().catch(() => {});
      showToast('Attached receipt payment to registration.');
      return resp;
    },
    [apiFetch, hasPermission, refreshExamFees, showToast],
  );

  const moveExamFeeAllocation = useCallback(
    async (
      allocationId: string,
      input: {
        targetRegistrationId: string;
        reason: string;
        confirmClosedAdjustment?: boolean;
      },
    ): Promise<void> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to move exam fee allocations.');
        showToast(err.message);
        throw err;
      }
      await apiFetch(`/api/exam-fee-allocations/${encodeURIComponent(allocationId)}/move`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
      await refreshExamFees().catch(() => {});
      showToast('Moved payment allocation to target registration.');
    },
    [apiFetch, hasPermission, refreshExamFees, showToast],
  );

  const unlinkExamFeeAllocation = useCallback(
    async (
      allocationId: string,
      input: {
        reason: string;
        confirmClosedAdjustment?: boolean;
      },
    ): Promise<void> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to unlink exam fee allocations.');
        showToast(err.message);
        throw err;
      }
      await apiFetch(`/api/exam-fee-allocations/${encodeURIComponent(allocationId)}/unlink`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
      await refreshExamFees().catch(() => {});
      showToast('Unlinked payment allocation.');
    },
    [apiFetch, hasPermission, refreshExamFees, showToast],
  );

  const previewReadyAcknowledgements = useCallback(
    async (notificationId: string): Promise<ReadyAckPreviewResult> => {
      const resp = await apiFetch<{ preview: ReadyAckPreviewResult }>(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/acknowledgements/ready-preview`,
      );
      return resp.preview;
    },
    [apiFetch],
  );

  const issueReadyAcknowledgements = useCallback(
    async (
      notificationId: string,
      input: { studentIds?: string[]; confirm: boolean; reason?: string },
    ): Promise<
      {
        issuedCount: number;
        issuedAcknowledgements: ExamAcknowledgementRecord[];
      } & ExamNotificationCandidatesResponse
    > => {
      if (!hasPermission('canEdit') && !hasPermission('canAdd')) {
        const err = new Error('Add or Edit permission is required to issue acknowledgements.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<
        {
          issuedCount: number;
          issuedAcknowledgements: ExamAcknowledgementRecord[];
        } & ExamNotificationCandidatesResponse
      >(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/acknowledgements/issue-ready`,
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      );
      setCachedNotificationCandidates(notificationId, resp, false);
      showToast(`Issued ${resp.issuedCount} ready acknowledgement(s).`);
      return resp;
    },
    [apiFetch, hasPermission, setCachedNotificationCandidates, showToast],
  );

  const issueExamAcknowledgement = useCallback(
    async (
      notificationId: string,
      input: { studentId: string; partial?: boolean; reason?: string; replacesAckId?: string },
    ): Promise<{ acknowledgement: ExamAcknowledgementRecord } & ExamNotificationCandidatesResponse> => {
      if (!hasPermission('canEdit') && !hasPermission('canAdd')) {
        const err = new Error('Add or Edit permission is required to issue acknowledgements.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<
        { acknowledgement: ExamAcknowledgementRecord } & ExamNotificationCandidatesResponse
      >(`/api/exam-notifications/${encodeURIComponent(notificationId)}/acknowledgements/issue`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
      setCachedNotificationCandidates(notificationId, resp, false);
      showToast(
        resp.acknowledgement.isPartial
          ? `Issued partial acknowledgement ${resp.acknowledgement.acknowledgementNo}.`
          : `Issued acknowledgement ${resp.acknowledgement.acknowledgementNo}.`,
      );
      return resp;
    },
    [apiFetch, hasPermission, setCachedNotificationCandidates, showToast],
  );

  const voidExamAcknowledgement = useCallback(
    async (
      notificationId: string,
      ackId: string,
      input: { reason: string; reissue?: boolean },
    ) => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to void acknowledgements.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<
        {
          voided: ExamAcknowledgementRecord;
          reissued: ExamAcknowledgementRecord | null;
        } & ExamNotificationCandidatesResponse
      >(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/acknowledgements/${encodeURIComponent(ackId)}/void`,
        { method: 'POST', body: JSON.stringify(input) },
      );
      setCachedNotificationCandidates(notificationId, resp, false);
      showToast(
        resp.reissued
          ? `Voided ${resp.voided.acknowledgementNo} and reissued ${resp.reissued.acknowledgementNo}.`
          : `Voided acknowledgement ${resp.voided.acknowledgementNo}.`,
      );
      return resp;
    },
    [apiFetch, hasPermission, setCachedNotificationCandidates, showToast],
  );

  const reissueAckWithRegNo = useCallback(
    async (notificationId: string, ackId: string, reason: string) => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to reissue acknowledgements.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<
        {
          voided: ExamAcknowledgementRecord;
          reissued: ExamAcknowledgementRecord;
        } & ExamNotificationCandidatesResponse
      >(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/acknowledgements/${encodeURIComponent(ackId)}/reissue-with-regno`,
        { method: 'POST', body: JSON.stringify({ reason }) },
      );
      setCachedNotificationCandidates(notificationId, resp, false);
      showToast(
        `Voided ${resp.voided.acknowledgementNo} and reissued ${resp.reissued.acknowledgementNo} with mapped Register No.`,
      );
      return resp;
    },
    [apiFetch, hasPermission, setCachedNotificationCandidates, showToast],
  );

  const fetchNotificationDdReport = useCallback(
    async (notificationId: string): Promise<NotificationDdReport> => {
      const resp = await apiFetch<{ report: NotificationDdReport }>(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/dd-report`,
      );
      return resp.report;
    },
    [apiFetch],
  );

  const hideDraftAcknowledgement = useCallback(
    async (
      notificationId: string,
      ackId: string,
      input: { reason: string; includeHidden?: boolean },
    ): Promise<ExamNotificationCandidatesResponse> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to remove draft/partial acknowledgements.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<ExamNotificationCandidatesResponse>(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/acknowledgements/${encodeURIComponent(ackId)}/hide-draft`,
        { method: 'POST', body: JSON.stringify(input) },
      );
      setCachedNotificationCandidates(notificationId, resp, Boolean(input.includeHidden));
      showToast('Draft / partial acknowledgement voided and hidden.');
      return resp;
    },
    [apiFetch, hasPermission, setCachedNotificationCandidates, showToast],
  );

  const previewNotificationDelete = useCallback(
    async (id: string): Promise<NotificationDeletePreview> => {
      const resp = await apiFetch<{ preview: NotificationDeletePreview }>(
        `/api/exam-notifications/${encodeURIComponent(id)}/delete-preview`,
      );
      return resp.preview;
    },
    [apiFetch],
  );

  const softDeleteExamNotification = useCallback(
    async (
      id: string,
      input: { confirmText?: string; reason?: string },
    ): Promise<{ voidedAcknowledgements: number; unlinkedPayments: number }> => {
      if (!hasPermission('canDelete')) {
        const err = new Error('Delete permission is required to delete exam notifications.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{
        deletedNotification: ExamNotificationRecord;
        voidedAcknowledgements: number;
        unlinkedPayments: number;
      }>(`/api/exam-notifications/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        body: JSON.stringify(input),
      });
      setExamNotifications((prev) => prev.filter((n) => n.id !== id));
      if (resp.deletedNotification) {
        setDeletedExamNotifications((prev) => [
          resp.deletedNotification,
          ...prev.filter((n) => n.id !== id),
        ]);
      }
      showToast(
        `Deleted notification "${resp.deletedNotification?.title || id}" (recoverable for 30 days).`,
      );
      return {
        voidedAcknowledgements: resp.voidedAcknowledgements || 0,
        unlinkedPayments: resp.unlinkedPayments || 0,
      };
    },
    [apiFetch, hasPermission, showToast],
  );

  const restoreExamNotification = useCallback(
    async (id: string, reason?: string): Promise<ExamNotificationRecord> => {
      if (!hasPermission('canDelete')) {
        const err = new Error('Delete permission is required to restore exam notifications.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ notification: ExamNotificationRecord }>(
        `/api/exam-notifications/${encodeURIComponent(id)}/restore`,
        { method: 'POST', body: JSON.stringify({ reason }) },
      );
      setDeletedExamNotifications((prev) => prev.filter((n) => n.id !== id));
      setExamNotifications((prev) => [resp.notification, ...prev.filter((n) => n.id !== id)]);
      showToast(`Restored notification "${resp.notification.title}".`);
      return resp.notification;
    },
    [apiFetch, hasPermission, showToast],
  );

  const updateExamNotificationStatus = useCallback(
    async (
      id: string,
      status: ExamNotificationStatus,
      reason?: string,
    ): Promise<{
      notification: ExamNotificationRecord;
      advanceCandidates: BatchAdvanceCandidate[];
    }> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to change notification status.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{
        notification: ExamNotificationRecord;
        advanceCandidates?: BatchAdvanceCandidate[];
      }>(`/api/exam-notifications/${encodeURIComponent(id)}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status, reason }),
      });
      setExamNotifications((prev) => prev.map((n) => (n.id === id ? resp.notification : n)));
      showToast(`Notification marked ${status}.`);
      return {
        notification: resp.notification,
        advanceCandidates: resp.advanceCandidates || [],
      };
    },
    [apiFetch, hasPermission, showToast],
  );

  const fetchNotificationAdvanceCandidates = useCallback(
    async (notificationId: string): Promise<BatchAdvanceCandidate[]> => {
      const resp = await apiFetch<{ advanceCandidates: BatchAdvanceCandidate[] }>(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/advance-preview`,
      );
      return resp.advanceCandidates || [];
    },
    [apiFetch],
  );

  const confirmAdvanceBatches = useCallback(
    async (
      notificationId: string,
      input: { batchIds: string[]; reason?: string },
    ): Promise<{ notification: ExamNotificationRecord; advancedCount: number }> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to advance batch semesters.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{
        notification: ExamNotificationRecord;
        advancedCount: number;
        batchSemesters: BatchSemesterProgressRecord[];
      }>(`/api/exam-notifications/${encodeURIComponent(notificationId)}/advance-batches`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
      setExamNotifications((prev) =>
        prev.map((n) => (n.id === notificationId ? resp.notification : n)),
      );
      setBatchSemesterProgress(resp.batchSemesters || []);
      showToast(`Advanced ${resp.advancedCount} batch(es) to their next semester.`);
      return {
        notification: resp.notification,
        advancedCount: resp.advancedCount,
      };
    },
    [apiFetch, hasPermission, showToast],
  );

  const saveNotificationFeeSchedule = useCallback(
    async (
      notificationId: string,
      input: {
        regularFeePerSemester: number;
        supplementaryTier1Fee: number;
        supplementaryTier2Fee: number;
        supplementaryTier3PlusFee: number;
        supplementarySeminarFlatFee: number;
        improvementFee?: number | null;
        otherFees?: ExamOtherFeeItem[];
        lateFeeTiers?: ExamLateFeeTier[];
      },
    ): Promise<ExamNotificationRecord> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to update fee schedules.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ notification: ExamNotificationRecord }>(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/fee-schedule`,
        { method: 'PUT', body: JSON.stringify(input) },
      );
      setExamNotifications((prev) =>
        prev.map((n) => (n.id === notificationId ? resp.notification : n)),
      );
      showToast('Fee schedule saved.');
      return resp.notification;
    },
    [apiFetch, hasPermission, showToast],
  );

  const fetchNotificationFile = useCallback(
    async (notificationId: string): Promise<{ blob: Blob; mimeType: string; fileName: string }> => {
      const token = tokenRef.current;
      const res = await fetch(`/api/exam-notifications/${encodeURIComponent(notificationId)}/file`, {
        credentials: 'same-origin',
        headers: {
          'X-Requested-With': 'RGIL-Portal',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errJson.error || 'Unable to load notification attachment.');
      }
      const blob = await res.blob();
      const mimeType = res.headers.get('Content-Type') || blob.type || 'application/pdf';
      const disp = res.headers.get('Content-Disposition') || '';
      const fnMatch = /filename="?([^"]+)"?/i.exec(disp);
      const fileName = fnMatch ? fnMatch[1] : `notification-${notificationId}.pdf`;
      return { blob, mimeType, fileName };
    },
    [],
  );

  const fetchNotificationCandidates = useCallback(
    async (
      notificationId: string,
      options?: { includeHidden?: boolean; forceRefresh?: boolean },
    ): Promise<ExamNotificationCandidatesResponse> => {
      const includeHidden = Boolean(options?.includeHidden);
      const forceRefresh = Boolean(options?.forceRefresh);
      const cacheKey = `${notificationId}:${includeHidden ? '1' : '0'}`;
      const cached = !forceRefresh ? candidatesCacheRef.current.get(cacheKey) : undefined;
      const flightKey = `${cacheKey}:${
        forceRefresh ? 'force' : `${cached?.cacheVersion || 'fresh'}:${cached?.deltaSeq ?? 0}`
      }`;

      const existingFlight = candidatesInFlightRef.current.get(flightKey);
      if (existingFlight) {
        return existingFlight;
      }

      const params = new URLSearchParams();
      if (includeHidden) params.set('include_hidden', '1');
      if (forceRefresh) {
        params.set('force_sync', '1');
      } else if (cached?.cacheVersion) {
        params.set('known_version', cached.cacheVersion);
        if (typeof cached.deltaSeq === 'number') {
          params.set('since_seq', String(cached.deltaSeq));
        }
      }
      const qs = params.toString() ? `?${params.toString()}` : '';

      type CandidatesApiResp = ExamNotificationCandidatesResponse & {
        unchanged?: boolean;
        version?: string;
        mode?: 'full' | 'delta';
        deltaSeq?: number;
        changedStudentIds?: string[];
        changedRegular?: ExamNotificationCandidatesResponse['regular'];
        changedArrears?: ExamNotificationCandidatesResponse['arrears'];
        changedCombined?: ExamNotificationCandidatesResponse['combined'];
      };

      const mergeByStudent = <T extends { studentId: string }>(
        prevList: T[],
        changedSet: Set<string>,
        replacements: T[],
      ): T[] => {
        if (changedSet.size === 0 && replacements.length === 0) return prevList;
        const replMap = new Map<string, T>();
        for (const r of replacements) replMap.set(r.studentId, r);
        const seen = new Set<string>();
        const next: T[] = [];
        for (const item of prevList) {
          if (changedSet.has(item.studentId)) {
            const updated = replMap.get(item.studentId);
            if (updated) {
              next.push(updated);
              seen.add(item.studentId);
            }
          } else {
            next.push(item);
            seen.add(item.studentId);
          }
        }
        for (const r of replacements) {
          if (!seen.has(r.studentId)) {
            next.push(r);
          }
        }
        return next;
      };

      const reqPromise = apiFetch<CandidatesApiResp>(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/candidates${qs}`,
      )
        .then((resp) => {
          if (resp.unchanged && cached) {
            if (typeof resp.deltaSeq === 'number' && resp.deltaSeq !== cached.deltaSeq) {
              cached.deltaSeq = resp.deltaSeq;
            }
            return cached;
          }
          if (resp.mode === 'delta' && cached) {
            const changedSet = new Set(resp.changedStudentIds || []);
            const merged: ExamNotificationCandidatesResponse = {
              ...cached,
              regular: mergeByStudent(cached.regular, changedSet, resp.changedRegular || []),
              arrears: mergeByStudent(cached.arrears, changedSet, resp.changedArrears || []),
              combined: mergeByStudent(cached.combined || [], changedSet, resp.changedCombined || []),
              acknowledgements: resp.acknowledgements ?? cached.acknowledgements,
              summary: resp.summary ?? cached.summary,
              latestReconcileBatch:
                resp.latestReconcileBatch !== undefined
                  ? resp.latestReconcileBatch
                  : cached.latestReconcileBatch,
              cacheVersion: resp.cacheVersion ?? cached.cacheVersion,
              deltaSeq: resp.deltaSeq ?? cached.deltaSeq,
            };
            candidatesCacheRef.current.set(cacheKey, merged);
            return merged;
          }
          candidatesCacheRef.current.set(cacheKey, resp);
          return resp;
        })
        .finally(() => {
          candidatesInFlightRef.current.delete(flightKey);
        });

      candidatesInFlightRef.current.set(flightKey, reqPromise);
      return reqPromise;
    },
    [apiFetch],
  );

  const fetchCandidatePaymentWhy = useCallback(
    async (
      notificationId: string,
      studentId: string,
    ): Promise<CandidatePaymentExplanationPayload> => {
      const resp = await apiFetch<{ explanation: CandidatePaymentExplanationPayload }>(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/candidates/${encodeURIComponent(studentId)}/why`,
      );
      return resp.explanation;
    },
    [apiFetch],
  );

  const fetchPaymentCleanupReport = useCallback(async (): Promise<PaymentCleanupReport | null> => {
    const resp = await apiFetch<{ report: PaymentCleanupReport | null }>(
      '/api/exam-notifications/cleanup-report',
    );
    return resp.report ?? null;
  }, [apiFetch]);

  const dismissPaymentCleanupBanner = useCallback(async (): Promise<PaymentCleanupReport | null> => {
    const resp = await apiFetch<{ report: PaymentCleanupReport | null }>(
      '/api/exam-notifications/cleanup-report/dismiss',
      { method: 'POST', body: JSON.stringify({}) },
    );
    return resp.report ?? null;
  }, [apiFetch]);

  const downloadPaymentCleanupCsv = useCallback(async (): Promise<void> => {
    const token = tokenRef.current;
    const res = await fetch('/api/exam-notifications/cleanup-report/export.csv', {
      credentials: 'same-origin',
      headers: {
        'X-Requested-With': 'RGIL-Portal',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (!res.ok) {
      const errJson = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errJson.error || 'Unable to export cleanup report CSV.');
    }
    const blob = await res.blob();
    const disp = res.headers.get('Content-Disposition') || '';
    const fnMatch = /filename="?([^"]+)"?/i.exec(disp);
    const fileName = fnMatch ? fnMatch[1] : 'payment-cleanup-report.csv';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, []);

  const saveStudentSupplementarySelection = useCallback(
    async (
      notificationId: string,
      input: {
        studentId: string;
        selectedPaperCodes: string[];
        untickedReasons?: Record<string, string>;
        reason?: string;
      },
    ): Promise<ExamNotificationCandidatesResponse | undefined> => {
      if (!hasPermission('canEdit') && !hasPermission('canAdd')) {
        const err = new Error('Add or Edit permission is required to save paper selections.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<ExamNotificationCandidatesResponse>(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/supplementary-selection`,
        { method: 'PUT', body: JSON.stringify(input) },
      );
      if (resp) {
        setCachedNotificationCandidates(notificationId, resp, false);
      }
      return resp;
    },
    [apiFetch, hasPermission, setCachedNotificationCandidates, showToast],
  );

  const setStudentSemesterOverride = useCallback(
    async (
      studentId: string,
      input: { overrideSemester: number; additionalSemesters?: number[]; reason: string },
    ) => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to override student semester.');
        showToast(err.message);
        throw err;
      }
      await apiFetch(`/api/students/${encodeURIComponent(studentId)}/semester-override`, {
        method: 'PUT',
        body: JSON.stringify(input),
      });
      invalidateNotificationCandidatesCache();
      showToast(`Saved semester override (Sem ${input.overrideSemester}).`);
    },
    [apiFetch, hasPermission, invalidateNotificationCandidatesCache, showToast],
  );

  const clearStudentSemesterOverride = useCallback(
    async (studentId: string, reason?: string) => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to clear semester override.');
        showToast(err.message);
        throw err;
      }
      await apiFetch(`/api/students/${encodeURIComponent(studentId)}/semester-override`, {
        method: 'DELETE',
        body: JSON.stringify({ reason }),
      });
      invalidateNotificationCandidatesCache();
      showToast('Cleared manual semester override.');
    },
    [apiFetch, hasPermission, invalidateNotificationCandidatesCache, showToast],
  );

  const setStudentOptionalChoice = useCallback(
    async (
      studentId: string,
      input: { semester: number; paperCode: string; reason?: string; isException?: boolean },
    ) => {
      if (!hasPermission('canEdit') && !hasPermission('canAdd')) {
        const err = new Error('Add or Edit permission is required to save optional paper choice.');
        showToast(err.message);
        throw err;
      }
      await apiFetch(`/api/students/${encodeURIComponent(studentId)}/optional-choice`, {
        method: 'PUT',
        body: JSON.stringify(input),
      });
      invalidateNotificationCandidatesCache();
      showToast(
        input.isException
          ? `Saved optional paper exception (${input.paperCode}).`
          : `Saved optional paper ${input.paperCode}.`,
      );
    },
    [apiFetch, hasPermission, invalidateNotificationCandidatesCache, showToast],
  );

  const addStudentArrearAdjustment = useCallback(
    async (
      notificationId: string,
      input: {
        studentId: string;
        semester: number;
        paperCode: string;
        paperName?: string;
        action: 'add' | 'remove';
        reason: string;
      },
    ) => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to adjust arrear papers.');
        showToast(err.message);
        throw err;
      }
      await apiFetch(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/arrear-adjustments`,
        { method: 'POST', body: JSON.stringify(input) },
      );
      invalidateNotificationCandidatesCache(notificationId);
      showToast(
        input.action === 'add'
          ? `Added arrear paper ${input.paperCode}.`
          : `Removed arrear paper ${input.paperCode}.`,
      );
    },
    [apiFetch, hasPermission, invalidateNotificationCandidatesCache, showToast],
  );

  const deleteStudentArrearAdjustment = useCallback(
    async (notificationId: string, adjId: string, reason?: string) => {
      if (!hasPermission('canEdit')) {
        const err = new Error('Edit permission is required to revert arrear adjustment.');
        showToast(err.message);
        throw err;
      }
      await apiFetch(
        `/api/exam-notifications/${encodeURIComponent(notificationId)}/arrear-adjustments/${encodeURIComponent(adjId)}`,
        { method: 'DELETE', body: JSON.stringify({ reason }) },
      );
      invalidateNotificationCandidatesCache(notificationId);
      showToast('Reverted manual arrear adjustment.');
    },
    [apiFetch, hasPermission, invalidateNotificationCandidatesCache, showToast],
  );

  const fetchRevaluationExams = useCallback(async (): Promise<RevaluationExamEligibilityItem[]> => {
    const resp = await apiFetch<{ exams: RevaluationExamEligibilityItem[] }>('/api/revaluation/exams');
    return resp.exams || [];
  }, [apiFetch]);

  const detectRevaluationFromAknuResults = useCallback(async (): Promise<{
    created: number;
    updated: number;
    notificationIds: string[];
  }> => {
    const resp = await apiFetch<{
      created?: number;
      updated?: number;
      notificationIds?: string[];
    }>('/api/revaluation/detect-from-results', {
      method: 'POST',
      body: JSON.stringify({ lookbackDays: 30 }),
    });
    const created = Number(resp.created) || 0;
    const updated = Number(resp.updated) || 0;
    const notificationIds = Array.isArray(resp.notificationIds) ? resp.notificationIds : [];
    if (created > 0 || updated > 0) {
      showToast(
        `Opened Revaluation window from AKNU results (${created} new, ${updated} updated).`,
      );
    } else {
      showToast('No recent uncovered AKNU result releases found within the last 30 days.');
    }
    return { created, updated, notificationIds };
  }, [apiFetch, showToast]);

  const fetchRevaluationDashboard = useCallback(
    async (
      notificationId: string,
      options?: { includeHidden?: boolean },
    ): Promise<RevaluationDashboardResponse> => {
      const qs = options?.includeHidden ? '?includeHidden=1' : '';
      const resp = await apiFetch<{ dashboard: RevaluationDashboardResponse }>(
        `/api/revaluation/${encodeURIComponent(notificationId)}${qs}`,
      );
      return resp.dashboard;
    },
    [apiFetch],
  );

  const saveRevaluationApplication = useCallback(
    async (
      notificationId: string,
      input: {
        studentId?: string;
        rollNo?: string;
        selectedPapers: Array<{ semester: number; paperCode: string; paperName?: string }>;
        notes?: string;
      },
    ): Promise<RevaluationApplicationRecord> => {
      if (!hasPermission('canAdd') && !hasPermission('canEdit')) {
        const err = new Error('Add or Edit permission is required to save revaluation applications.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ application: RevaluationApplicationRecord }>(
        `/api/revaluation/${encodeURIComponent(notificationId)}/applications`,
        { method: 'POST', body: JSON.stringify(input) },
      );
      showToast(
        `Saved revaluation application for ${resp.application.rollNo} (${resp.application.subjectCount} subject(s) · ₹${resp.application.feeDue.toLocaleString('en-IN')}).`,
      );
      return resp.application;
    },
    [apiFetch, hasPermission, showToast],
  );

  const deleteRevaluationApplication = useCallback(
    async (notificationId: string, applicationId: string, reason: string): Promise<void> => {
      if (!hasPermission('canAdd') && !hasPermission('canEdit')) {
        const err = new Error('Add or Edit permission is required to withdraw revaluation applications.');
        showToast(err.message);
        throw err;
      }
      await apiFetch(
        `/api/revaluation/${encodeURIComponent(notificationId)}/applications/${encodeURIComponent(applicationId)}`,
        { method: 'DELETE', body: JSON.stringify({ reason }) },
      );
      showToast('Withdrew revaluation application.');
    },
    [apiFetch, hasPermission, showToast],
  );

  const reconcileRevaluationPayments = useCallback(
    async (notificationId: string): Promise<{ matchedCount: number; allocatedTotal: number }> => {
      if (!hasPermission('canAdd') && !hasPermission('canEdit')) {
        const err = new Error('Add or Edit permission is required to reconcile revaluation payments.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ matchedCount: number; allocatedTotal: number }>(
        `/api/revaluation/${encodeURIComponent(notificationId)}/reconcile`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      showToast(
        resp.matchedCount > 0
          ? `Matched ${resp.matchedCount} revaluation payment(s) (₹${Number(resp.allocatedTotal || 0).toLocaleString('en-IN')}).`
          : 'Revaluation receipts are already up to date.',
      );
      return { matchedCount: resp.matchedCount || 0, allocatedTotal: resp.allocatedTotal || 0 };
    },
    [apiFetch, hasPermission, showToast],
  );

  const attachRevaluationPayment = useCallback(
    async (
      notificationId: string,
      input: {
        applicationId: string;
        examFeeId: string;
        amount?: number;
        reason: string;
      },
    ): Promise<{ feePaid: number; status: RevaluationApplicationStatus }> => {
      if (!hasPermission('canAdd') && !hasPermission('canEdit')) {
        const err = new Error('Add or Edit permission is required to attach revaluation receipts.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ feePaid: number; status: RevaluationApplicationStatus }>(
        `/api/revaluation/${encodeURIComponent(notificationId)}/payments/attach`,
        { method: 'POST', body: JSON.stringify(input) },
      );
      showToast('Attached revaluation fee receipt.');
      return { feePaid: resp.feePaid, status: resp.status };
    },
    [apiFetch, hasPermission, showToast],
  );

  const unlinkRevaluationPayment = useCallback(
    async (
      notificationId: string,
      input: { allocationId: string; reason: string },
    ): Promise<{ feePaid: number; status: RevaluationApplicationStatus }> => {
      if (!hasPermission('canAdd') && !hasPermission('canEdit')) {
        const err = new Error('Add or Edit permission is required to unlink revaluation receipts.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ feePaid: number; status: RevaluationApplicationStatus }>(
        `/api/revaluation/${encodeURIComponent(notificationId)}/payments/unlink`,
        { method: 'POST', body: JSON.stringify(input) },
      );
      showToast('Unlinked revaluation payment allocation.');
      return { feePaid: resp.feePaid, status: resp.status };
    },
    [apiFetch, hasPermission, showToast],
  );

  const issueRevaluationAcknowledgement = useCallback(
    async (
      notificationId: string,
      input: { applicationId: string; replacesAckId?: string; reason?: string },
    ): Promise<RevaluationAcknowledgementRecord> => {
      if (!hasPermission('canAdd') && !hasPermission('canEdit')) {
        const err = new Error('Add or Edit permission is required to issue revaluation acknowledgements.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ acknowledgement: RevaluationAcknowledgementRecord }>(
        `/api/revaluation/${encodeURIComponent(notificationId)}/acknowledgements/issue`,
        { method: 'POST', body: JSON.stringify(input) },
      );
      showToast(`Issued revaluation acknowledgement ${resp.acknowledgement.acknowledgementNo}.`);
      return resp.acknowledgement;
    },
    [apiFetch, hasPermission, showToast],
  );

  const voidRevaluationAcknowledgement = useCallback(
    async (
      notificationId: string,
      ackId: string,
      input: { reason: string; reissue?: boolean },
    ): Promise<{
      voided: RevaluationAcknowledgementRecord;
      reissued: RevaluationAcknowledgementRecord | null;
    }> => {
      if (!hasPermission('canAdd') && !hasPermission('canEdit')) {
        const err = new Error('Add or Edit permission is required to void revaluation acknowledgements.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{
        voided: RevaluationAcknowledgementRecord;
        reissued: RevaluationAcknowledgementRecord | null;
      }>(
        `/api/revaluation/${encodeURIComponent(notificationId)}/acknowledgements/${encodeURIComponent(ackId)}/void`,
        { method: 'POST', body: JSON.stringify(input) },
      );
      showToast(
        resp.reissued
          ? `Voided ${resp.voided.acknowledgementNo} and reissued ${resp.reissued.acknowledgementNo}.`
          : `Voided revaluation acknowledgement ${resp.voided.acknowledgementNo}.`,
      );
      return { voided: resp.voided, reissued: resp.reissued };
    },
    [apiFetch, hasPermission, showToast],
  );

  const hideRevaluationAcknowledgement = useCallback(
    async (
      notificationId: string,
      ackId: string,
      reason?: string,
    ): Promise<RevaluationAcknowledgementRecord> => {
      if (!hasPermission('canAdd') && !hasPermission('canEdit')) {
        const err = new Error('Add or Edit permission is required to hide revaluation acknowledgements.');
        showToast(err.message);
        throw err;
      }
      const resp = await apiFetch<{ acknowledgement: RevaluationAcknowledgementRecord }>(
        `/api/revaluation/${encodeURIComponent(notificationId)}/acknowledgements/${encodeURIComponent(ackId)}/hide`,
        { method: 'POST', body: JSON.stringify({ reason }) },
      );
      showToast(`Hidden voided acknowledgement ${resp.acknowledgement.acknowledgementNo}.`);
      return resp.acknowledgement;
    },
    [apiFetch, hasPermission, showToast],
  );

  const bulkApplyStudentPatches = useCallback(
    async (
      updates: Array<{ studentId: string; patch: Partial<StudentRecord> }>,
      reason: string,
    ): Promise<number> => {
      if (!hasPermission('canEdit')) {
        const err = new Error('You do not have permission to bulk-update student records.');
        showToast(err.message);
        throw err;
      }
      if (updates.length === 0) return 0;
      const patchMap = new Map(updates.map((u) => [u.studentId, u.patch]));
      const toPersist: StudentRecord[] = [];
      const nextStudents = students.map((s) => {
        if (s.deleted) return s;
        const p = patchMap.get(s.id);
        if (!p) return s;
        // Preserve Discontinued guardrail
        const safePatch = { ...p };
        if (s.status === 'Discontinued' && safePatch.status && safePatch.status !== 'Discontinued') {
          delete safePatch.status;
        }
        const merged: StudentRecord = { ...s, ...safePatch };
        merged.flaggedIssue = deriveIssue(merged);
        toPersist.push(merged);
        return merged;
      });

      if (toPersist.length === 0) return 0;
      await apiFetch('/api/students/batch-edit', {
        method: 'POST',
        body: JSON.stringify({ students: toPersist, reason }),
      });
      setStudents(nextStudents);
      showToast(`Updated ${toPersist.length} student record${toPersist.length === 1 ? '' : 's'}.`);
      return toPersist.length;
    },
    [apiFetch, hasPermission, showToast, students],
  );

  const fetchLocalLlmStatus = useCallback(async () => {
    return apiFetch<{
      online: boolean;
      baseUrl: string;
      configuredModel: string;
      activeModel: string;
      modelInstalled: boolean;
      installedModels: Array<{
        name: string;
        sizeBytes: number;
        parameterSize: string;
        quantization: string;
        modifiedAt: string;
      }>;
      recommendedModels: Array<{ name: string; sizeLabel: string; note: string }>;
      error: string | null;
      embeddingModel?: string | null;
      dbProfile?: Record<string, unknown>;
      schemaSummary?: Record<string, unknown>;
      ragDocumentCount?: number;
      ragChunkCount?: number;
      webKnowledgeCount?: number;
    }>('/api/local-llm/status');
  }, [apiFetch]);

  const selectLocalLlmModel = useCallback(
    async (model: string): Promise<string> => {
      const resp = await apiFetch<{ activeModel: string }>('/api/local-llm/select-model', {
        method: 'POST',
        body: JSON.stringify({ model }),
      });
      showToast(`Active local LLM switched to ${resp.activeModel}`);
      return resp.activeModel;
    },
    [apiFetch, showToast],
  );

  const askLocalLlm = useCallback(
    async (input: {
      mode: 'search' | 'summary' | 'notice';
      prompt?: string;
      noticeType?: string;
      cohortCourse?: string;
      cohortBatch?: string;
      overrideFilters?: Record<string, unknown>;
      allowWebLearning?: boolean;
    }): Promise<Record<string, unknown>> => {
      return apiFetch<Record<string, unknown>>('/api/local-llm/ask', {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },
    [apiFetch],
  );

  const sendAiChatMessage = useCallback(
    async (input: {
      conversationId?: string;
      prompt: string;
      attachment?: { fileName: string; mimeType?: string; dataBase64: string } | null;
      overrideFilters?: Record<string, unknown> | null;
    }): Promise<Record<string, unknown>> => {
      return apiFetch<Record<string, unknown>>('/api/local-llm/chat', {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },
    [apiFetch],
  );

  const fetchAiConversations = useCallback(async (): Promise<Array<Record<string, unknown>>> => {
    const resp = await apiFetch<{ conversations?: Array<Record<string, unknown>> }>(
      '/api/local-llm/conversations',
    );
    return Array.isArray(resp.conversations) ? resp.conversations : [];
  }, [apiFetch]);

  const createAiConversation = useCallback(
    async (title?: string): Promise<Record<string, unknown>> => {
      const resp = await apiFetch<{ conversation: Record<string, unknown> }>(
        '/api/local-llm/conversations',
        {
          method: 'POST',
          body: JSON.stringify({ title }),
        },
      );
      return resp.conversation;
    },
    [apiFetch],
  );

  const fetchAiConversationMessages = useCallback(
    async (
      conversationId: string,
    ): Promise<{ conversation: Record<string, unknown>; messages: Array<Record<string, unknown>> }> => {
      const resp = await apiFetch<{
        conversation: Record<string, unknown>;
        messages?: Array<Record<string, unknown>>;
      }>(`/api/local-llm/conversations/${encodeURIComponent(conversationId)}`);
      return {
        conversation: resp.conversation,
        messages: Array.isArray(resp.messages) ? resp.messages : [],
      };
    },
    [apiFetch],
  );

  const deleteAiConversation = useCallback(
    async (conversationId: string): Promise<void> => {
      await apiFetch(`/api/local-llm/conversations/${encodeURIComponent(conversationId)}`, {
        method: 'DELETE',
      });
      showToast('Conversation deleted.');
    },
    [apiFetch, showToast],
  );

  const submitAiMessageFeedback = useCallback(
    async (input: {
      messageId: string;
      rating: -1 | 0 | 1;
      note?: string;
      approveAsMemory?: boolean;
    }): Promise<Record<string, unknown>> => {
      const resp = await apiFetch<Record<string, unknown>>(
        `/api/local-llm/messages/${encodeURIComponent(input.messageId)}/feedback`,
        {
          method: 'POST',
          body: JSON.stringify({
            rating: input.rating,
            note: input.note,
            approveAsMemory: input.approveAsMemory,
          }),
        },
      );
      showToast(
        input.approveAsMemory
          ? 'Verified and saved to trusted AI memory.'
          : input.rating > 0
            ? 'Feedback recorded: marked helpful.'
            : 'Feedback recorded.',
      );
      return resp;
    },
    [apiFetch, showToast],
  );

  const fetchAiRagDocuments = useCallback(async (): Promise<Array<Record<string, unknown>>> => {
    const resp = await apiFetch<{ documents?: Array<Record<string, unknown>> }>(
      '/api/local-llm/rag/documents',
    );
    return Array.isArray(resp.documents) ? resp.documents : [];
  }, [apiFetch]);

  const indexAiRagDocument = useCallback(
    async (input: {
      title?: string;
      docType?: string;
      sourceName?: string;
      contentText?: string;
      fileName?: string;
      mimeType?: string;
      dataBase64?: string;
    }): Promise<Record<string, unknown>> => {
      const resp = await apiFetch<{ document: Record<string, unknown> }>(
        '/api/local-llm/rag/documents',
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      );
      showToast('Indexed document into local RAG knowledge base.');
      return resp.document;
    },
    [apiFetch, showToast],
  );

  const deleteAiRagDocument = useCallback(
    async (id: string): Promise<void> => {
      await apiFetch(`/api/local-llm/rag/documents/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      showToast('Removed document from local knowledge base.');
    },
    [apiFetch, showToast],
  );

  const fetchAiSchema = useCallback(
    async (refresh = false): Promise<Record<string, unknown>> => {
      const resp = await apiFetch<{ schema: Record<string, unknown> }>(
        `/api/local-llm/schema${refresh ? '?refresh=1' : ''}`,
      );
      return resp.schema;
    },
    [apiFetch],
  );

  const fetchLocalLlmMemories = useCallback(async (): Promise<Array<Record<string, unknown>>> => {
    const resp = await apiFetch<{ memories?: Array<Record<string, unknown>> }>('/api/local-llm/memories');
    return Array.isArray(resp.memories) ? resp.memories : [];
  }, [apiFetch]);

  const saveLocalLlmMemory = useCallback(
    async (input: {
      kind: 'query_example' | 'term_rule' | 'insight_note';
      questionPattern: string;
      filters: Record<string, unknown>;
      ruleNote?: string;
    }): Promise<Record<string, unknown>> => {
      const resp = await apiFetch<{ memory: Record<string, unknown> }>('/api/local-llm/memories', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      showToast('Saved to Local AI Learning Memory.');
      return resp.memory;
    },
    [apiFetch, showToast],
  );

  const deleteLocalLlmMemory = useCallback(
    async (id: string): Promise<void> => {
      await apiFetch(`/api/local-llm/memories/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      showToast('Removed learned AI rule.');
    },
    [apiFetch, showToast],
  );

  const fetchLocalLlmKnowledge = useCallback(async (): Promise<Array<Record<string, unknown>>> => {
    const resp = await apiFetch<{ knowledge?: Array<Record<string, unknown>> }>('/api/local-llm/knowledge');
    return Array.isArray(resp.knowledge) ? resp.knowledge : [];
  }, [apiFetch]);

  const researchExternalTopic = useCallback(
    async (input: { topic: string; sourceUrl?: string }): Promise<Record<string, unknown>> => {
      const resp = await apiFetch<Record<string, unknown>>('/api/local-llm/research', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      showToast('Gathered external knowledge and saved locally.');
      return resp;
    },
    [apiFetch, showToast],
  );

  const runAutonomousWebLearning = useCallback(
    async (maxTopics = 4): Promise<Record<string, unknown>> => {
      const resp = await apiFetch<Record<string, unknown>>('/api/local-llm/knowledge/auto-learn', {
        method: 'POST',
        body: JSON.stringify({ maxTopics }),
      });
      const learnedArr = Array.isArray(resp.learned) ? resp.learned : [];
      showToast(
        learnedArr.length > 0
          ? `Autonomously learned ${learnedArr.length} new topic(s) from public sources.`
          : 'Knowledge base is already up to date.',
      );
      return resp;
    },
    [apiFetch, showToast],
  );

  const deleteLocalLlmKnowledge = useCallback(
    async (id: string): Promise<void> => {
      await apiFetch(`/api/local-llm/knowledge/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      showToast('Removed learned knowledge item.');
    },
    [apiFetch, showToast],
  );

  const fetchDailySummary = useCallback(
    async (forceRefresh = false): Promise<DailySummaryReport> => {
      const resp = await apiFetch<{ summary: DailySummaryReport }>(
        `/api/automation/summary${forceRefresh ? '?refresh=1' : ''}`,
      );
      return resp.summary;
    },
    [apiFetch],
  );

  const fetchAutomationRuns = useCallback(
    async (limit = 30): Promise<AutomationRunRecord[]> => {
      const resp = await apiFetch<{ runs: AutomationRunRecord[] }>(
        `/api/automation/runs?limit=${encodeURIComponent(String(limit))}`,
      );
      return resp.runs || [];
    },
    [apiFetch],
  );

  const fetchAutomationRunDetail = useCallback(
    async (runId: string): Promise<AutomationRunRecord> => {
      const resp = await apiFetch<{ run: AutomationRunRecord }>(
        `/api/automation/runs/${encodeURIComponent(runId)}`,
      );
      return resp.run;
    },
    [apiFetch],
  );

  const runAutomationAutoCheck = useCallback(async () => {
    const resp = await apiFetch<{
      linkedFees: number;
      syncedClassifications: number;
      runsCreated: string[];
      summary: DailySummaryReport;
    }>('/api/automation/run-check', {
      method: 'POST',
    });
    if (resp.linkedFees > 0 || resp.syncedClassifications > 0) {
      if (user) {
        await loadWorkspaceData(user);
      }
      showToast(
        `Auto-check completed: linked ${resp.linkedFees} receipt(s), updated ${resp.syncedClassifications} CGPA summary record(s).`,
      );
    } else {
      showToast('All links and classifications are already up to date.');
    }
    return resp;
  }, [apiFetch, loadWorkspaceData, showToast, user]);

  const undoAutomationRun = useCallback(
    async (runId: string, reason?: string) => {
      const resp = await apiFetch<{ run: AutomationRunRecord; restoredCount: number }>(
        `/api/automation/runs/${encodeURIComponent(runId)}/undo`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: reason || 'Undone from Automation Journal' }),
        },
      );
      if (user) {
        await loadWorkspaceData(user);
      }
      showToast(`Undid "${resp.run.title}" (${resp.restoredCount} item(s) restored).`);
      return resp;
    },
    [apiFetch, loadWorkspaceData, showToast, user],
  );

  const fetchAutomationSettings = useCallback(async (): Promise<AutomationSettingsPayload> => {
    const resp = await apiFetch<{ settings: AutomationSettingsPayload }>('/api/automation/settings');
    return resp.settings;
  }, [apiFetch]);

  const saveAutomationSettings = useCallback(
    async (payload: {
      prefs?: Partial<AutomationPrefsConfig>;
      scholarshipRules?: Partial<SharedScholarshipRulesConfig>;
    }): Promise<AutomationSettingsPayload> => {
      const resp = await apiFetch<{ settings: AutomationSettingsPayload }>('/api/automation/settings', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      showToast('Shared automation settings saved.');
      return resp.settings;
    },
    [apiFetch, showToast],
  );

  const fetchAadhaarKeyStatus = useCallback(async (): Promise<boolean> => {
    const resp = await apiFetch<{ configured: boolean }>('/api/system/aadhaar-key-status');
    return Boolean(resp.configured);
  }, [apiFetch]);

  const fetchStudentIdentifiers = useCallback(
    async (studentId: string) => {
      return apiFetch<{
        studentId: string;
        regNo: string;
        regNoPending: boolean;
        admissionNo: string;
        aadhaarMasked: string;
        aadhaarConsentNote: string;
        hasStoredAadhaar: boolean;
        identifiers: StudentIdentifierSummary[];
      }>(`/api/students/${encodeURIComponent(studentId)}/identifiers`);
    },
    [apiFetch],
  );

  const revealStudentAadhaar = useCallback(
    async (studentId: string, reason: string) => {
      return apiFetch<{
        aadhaarNumber: string;
        formatted: string;
        masked: string;
        last4: string;
        consentNote: string;
      }>(`/api/students/${encodeURIComponent(studentId)}/aadhaar/reveal`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
    },
    [apiFetch],
  );

  const deleteStudentAadhaar = useCallback(
    async (studentId: string, reason: string) => {
      await apiFetch(`/api/students/${encodeURIComponent(studentId)}/aadhaar`, {
        method: 'DELETE',
        body: JSON.stringify({ reason }),
      });
      setStudents((prev) =>
        prev.map((s) =>
          s.id === studentId || s.regNo === studentId
            ? { ...s, aadhaarMasked: '', aadhaarConsentNote: '' }
            : s,
        ),
      );
      showToast('Deleted stored Aadhaar data and recorded audit log.');
    },
    [apiFetch, showToast],
  );

  const fetchFeeMatchReviews = useCallback(
    async (status?: string) => {
      const qs = status && status !== 'all' ? `?status=${encodeURIComponent(status)}` : '';
      return apiFetch<{ items: FeeMatchReviewRecord[]; counts: Record<string, number> }>(
        `/api/fee-matches/reviews${qs}`,
      );
    },
    [apiFetch],
  );

  const confirmFeeMatchReview = useCallback(
    async (
      reviewId: string,
      input: { studentId: string; note?: string; saveAadhaarVariant?: boolean },
    ) => {
      const resp = await apiFetch<{
        review: FeeMatchReviewRecord;
        variantAdded: boolean;
        reconciledNotifications: number;
      }>(`/api/fee-matches/reviews/${encodeURIComponent(reviewId)}/confirm`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
      await refreshExamFees();
      showToast(
        resp.variantAdded
          ? 'Confirmed match & saved Aadhaar variant alias for future receipts.'
          : 'Confirmed fee receipt match.',
      );
      return resp;
    },
    [apiFetch, refreshExamFees, showToast],
  );

  const rejectFeeMatchReview = useCallback(
    async (reviewId: string, reason: string) => {
      const resp = await apiFetch<{ review: FeeMatchReviewRecord }>(
        `/api/fee-matches/reviews/${encodeURIComponent(reviewId)}/reject`,
        {
          method: 'POST',
          body: JSON.stringify({ reason }),
        },
      );
      await refreshExamFees();
      showToast('Marked suggested match as rejected.');
      return resp;
    },
    [apiFetch, refreshExamFees, showToast],
  );

  const createStudentFromFeeReview = useCallback(
    async (
      reviewId: string,
      input: {
        admissionNo: string;
        fullName?: string;
        fatherName?: string;
        dob?: string;
        gender?: string;
        course?: string;
        batch?: string;
        mobile?: string;
        aadhaarConsentNote?: string;
      },
    ) => {
      const resp = await apiFetch<{
        student: StudentRecord;
        review: FeeMatchReviewRecord;
        reconciledNotifications: number;
      }>(`/api/fee-matches/reviews/${encodeURIComponent(reviewId)}/create-student`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
      if (resp.student) {
        setStudents((prev) => [resp.student, ...prev.filter((s) => s.id !== resp.student.id)]);
      }
      await refreshExamFees();
      showToast(`Created student ${resp.student.fullName} and linked receipt.`);
      return resp;
    },
    [apiFetch, refreshExamFees, showToast],
  );

  const unlinkFeeMatch = useCallback(
    async (idOrReviewId: string, reason?: string) => {
      const resp = await apiFetch<{
        examFeeId: string;
        unlinkedAllocationsCount: number;
        review: FeeMatchReviewRecord;
      }>(`/api/exam-fees/${encodeURIComponent(idOrReviewId)}/unlink`, {
        method: 'POST',
        body: JSON.stringify({ reason: reason || 'Unlinked from Exam Fees' }),
      });
      await refreshExamFees();
      showToast('Unlinked fee receipt and moved to Review Matches.');
      return resp;
    },
    [apiFetch, refreshExamFees, showToast],
  );

  const previewFirstYearStudents = useCallback(
    async (rows: Record<string, unknown>[]) => {
      const resp = await apiFetch<{ preview: FirstYearUploadPreviewResult }>(
        '/api/students/first-year/preview',
        {
          method: 'POST',
          body: JSON.stringify({ rows }),
        },
      );
      return resp.preview;
    },
    [apiFetch],
  );

  const importFirstYearStudents = useCallback(
    async (input: {
      rows: Record<string, unknown>[];
      fileName?: string;
      skipInvalidAndDuplicates?: boolean;
    }) => {
      const resp = await apiFetch<{
        batchId: string;
        importedCount: number;
        skippedCount: number;
        autoLinkedFeesCount: number;
        students: StudentRecord[];
      }>('/api/students/first-year/import', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      if (Array.isArray(resp.students) && resp.students.length > 0) {
        setStudents((prev) => {
          const map = new Map(prev.map((s) => [s.id, s]));
          for (const st of resp.students) map.set(st.id, st);
          return Array.from(map.values());
        });
      }
      if (resp.autoLinkedFeesCount > 0) {
        void refreshExamFees();
      }
      showToast(
        `Imported ${resp.importedCount} first-year student(s)${resp.autoLinkedFeesCount > 0 ? ` · Auto-linked ${resp.autoLinkedFeesCount} fee receipt(s)` : ''}.`,
      );
      return resp;
    },
    [apiFetch, refreshExamFees, showToast],
  );

  const fetchFirstYearBatches = useCallback(async () => {
    const resp = await apiFetch<{ batches: FirstYearUploadBatchRecord[] }>(
      '/api/students/first-year/batches',
    );
    return resp.batches || [];
  }, [apiFetch]);

  const undoFirstYearBatch = useCallback(
    async (batchId: string, reason?: string) => {
      const resp = await apiFetch<{
        batchId: string;
        removedStudentsCount: number;
        unlinkedFeesCount: number;
      }>(`/api/students/first-year/undo/${encodeURIComponent(batchId)}`, {
        method: 'POST',
        body: JSON.stringify({ reason: reason || 'Undone by staff' }),
      });
      if (user) {
        await loadWorkspaceData(user);
      }
      showToast(
        `Undid batch: removed ${resp.removedStudentsCount} student(s), unlinked ${resp.unlinkedFeesCount} receipt(s).`,
      );
      return resp;
    },
    [apiFetch, loadWorkspaceData, showToast, user],
  );

  const previewRegNoMapping = useCallback(
    async (rows: Record<string, unknown>[]) => {
      const resp = await apiFetch<{ preview: RegNoMappingPreviewResult }>(
        '/api/students/reg-no-mapping/preview',
        {
          method: 'POST',
          body: JSON.stringify({ rows }),
        },
      );
      return resp.preview;
    },
    [apiFetch],
  );

  const applyRegNoMapping = useCallback(
    async (input: { rows: Record<string, unknown>[]; fileName?: string }) => {
      const resp = await apiFetch<{
        batchId: string;
        matchedCount: number;
        autoLinkedFeesCount: number;
        reconciledNotificationsCount: number;
        preview: RegNoMappingPreviewResult;
      }>('/api/students/reg-no-mapping/apply', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      if (user) {
        await loadWorkspaceData(user);
      }
      invalidateNotificationCandidatesCache();
      showToast(
        `Mapped ${resp.matchedCount} Register Number(s)${resp.autoLinkedFeesCount > 0 ? ` · Auto-linked ${resp.autoLinkedFeesCount} fee receipt(s)` : ''}.`,
      );
      return resp;
    },
    [apiFetch, invalidateNotificationCandidatesCache, loadWorkspaceData, showToast, user],
  );

  const fetchRegNoMappingBatches = useCallback(async () => {
    const resp = await apiFetch<{ batches: RegNoMappingBatchRecord[] }>(
      '/api/students/reg-no-mapping/batches',
    );
    return resp.batches || [];
  }, [apiFetch]);

  const undoRegNoMappingBatch = useCallback(
    async (batchId: string, reason?: string) => {
      const resp = await apiFetch<{
        batchId: string;
        revertedStudentsCount: number;
      }>(`/api/students/reg-no-mapping/undo/${encodeURIComponent(batchId)}`, {
        method: 'POST',
        body: JSON.stringify({ reason: reason || 'Undone by staff' }),
      });
      if (user) {
        await loadWorkspaceData(user);
      }
      invalidateNotificationCandidatesCache();
      showToast(
        `Undid mapping batch: cleared Register Number on ${resp.revertedStudentsCount} student(s).`,
      );
      return resp;
    },
    [apiFetch, invalidateNotificationCandidatesCache, loadWorkspaceData, showToast, user],
  );

  const fetchFeeCounterCorrections = useCallback(async () => {
    const resp = await apiFetch<{ items: FeeCounterCorrectionItem[] }>(
      '/api/exam-fees/corrections-report',
    );
    return resp.items || [];
  }, [apiFetch]);

  const fetchNeedsAttentionFeed = useCallback(async () => {
    const resp = await apiFetch<{ feed: NeedsAttentionFeedPayload }>(
      '/api/automation/needs-attention',
    );
    return resp.feed;
  }, [apiFetch]);

  const value: RecordsContextValue = {
    user,
    authReady,
    needsInitialSetup,
    isSuperAdmin,
    permissions,
    hasPermission,
    isLoadingRecords,
    initializeSuperAdmin,
    signIn,
    signOutUser,
    changeOwnCredentials,
    staffUsers,
    auditLogs,
    refreshStaffUsers,
    refreshAuditLogs,
    createStaffUser,
    updateStaffUser,
    deleteStaffUser,
    revokeStaffSessions,
    currentPage,
    currentRoute,
    historyState,
    navigationNonce,
    selectedStudentId,
    studentPreset,
    navigate,
    updateRouteQuery,
    snapshotListState,
    consumeRowHighlight,
    goBack,
    resetRouteFilters,
    students,
    activeStudents,
    results,
    syncLogs,
    examFees,
    examFeesLastSynced,
    examFeesError,
    liveSyncStatus,
    liveLastSyncedAt,
    liveEventSeq,
    lastLiveEvent,
    examFeeDiagnostics,
    fetchExamFeeDiagnostics,
    refreshExamFees,
    fetchExamFeesLedger,
    previewDeleteExamFees,
    softDeleteExamFee,
    bulkSoftDeleteExamFees,
    restoreExamFee,
    selectedStudent,
    flaggedStudents,
    decemberBirthdays,
    cohortSummaries,
    cohortProgressMap,
    metrics,
    addStudent,
    updateStudent,
    fetchAadhaarKeyStatus,
    fetchStudentIdentifiers,
    revealStudentAadhaar,
    deleteStudentAadhaar,
    fetchFeeMatchReviews,
    confirmFeeMatchReview,
    rejectFeeMatchReview,
    createStudentFromFeeReview,
    unlinkFeeMatch,
    previewFirstYearStudents,
    importFirstYearStudents,
    fetchFirstYearBatches,
    undoFirstYearBatch,
    previewRegNoMapping,
    applyRegNoMapping,
    fetchRegNoMappingBatches,
    undoRegNoMappingBatch,
    fetchFeeCounterCorrections,
    fetchNeedsAttentionFeed,
    setStudentDiscontinuation,
    reEvaluateStudentStatus,
    deleteStudent,
    mergeFieldValues,
    autoTidyRecords,
    bulkImportStudents,
    bulkImportResults,
    bulkUploadStudentPhotos,
    uploadStudentPhoto,
    deleteStudentPhoto,
    parseReadmissionOrder,
    applyReadmissionUpdates,
    savedReadmissionOrders,
    refreshReadmissionOrders,
    fetchReadmissionOrderFile,
    deleteSavedReadmissionOrder,
    fetchStudentReadmissionHistory,
    fetchReadmissionCorrections,
    deleteReadmissionCorrection,
    examSchedules,
    refreshExamSchedules,
    parseExamTimetable,
    saveExamSchedules,
    syncExamsFromStoredResults,
    updateExamSchedule,
    deleteExamSchedule,
    fetchExamTimetableFile,
    examNotifications,
    deletedExamNotifications,
    batchSemesterProgress,
    paperCatalog,
    refreshExamNotifications,
    refreshDeletedExamNotifications,
    refreshBatchSemesterProgress,
    updateBatchSemesterProgress,
    confirmAllBatchSemesters,
    refreshPaperCatalog,
    updatePaperCatalogItem,
    parseNotificationPdf,
    previewExamNotification,
    createExamNotification,
    updateExamNotification,
    updateNotificationOptionalPapers,
    previewReconcileNotification,
    reconcileNotificationPayments,
    previewReconcileAllOpen,
    reconcileAllOpenNotifications,
    recalculateCandidateAllocations,
    confirmExamFeeAllocation,
    changeAllocationSemester,
    applyCrossTypeSurplusSuggestion,
    undoReconcileBatch,
    fetchFeeAllocationTargets,
    attachExamFeeAllocation,
    moveExamFeeAllocation,
    unlinkExamFeeAllocation,
    previewReadyAcknowledgements,
    issueReadyAcknowledgements,
    issueExamAcknowledgement,
    voidExamAcknowledgement,
    reissueAckWithRegNo,
    fetchNotificationDdReport,
    hideDraftAcknowledgement,
    previewNotificationDelete,
    softDeleteExamNotification,
    restoreExamNotification,
    updateExamNotificationStatus,
    fetchNotificationAdvanceCandidates,
    confirmAdvanceBatches,
    saveNotificationFeeSchedule,
    fetchNotificationFile,
    getCachedNotificationCandidates,
    invalidateNotificationCandidatesCache,
    fetchNotificationCandidates,
    fetchCandidatePaymentWhy,
    fetchPaymentCleanupReport,
    dismissPaymentCleanupBanner,
    downloadPaymentCleanupCsv,
    saveStudentSupplementarySelection,
    setStudentSemesterOverride,
    clearStudentSemesterOverride,
    setStudentOptionalChoice,
    addStudentArrearAdjustment,
    deleteStudentArrearAdjustment,
    fetchRevaluationExams,
    detectRevaluationFromAknuResults,
    fetchRevaluationDashboard,
    saveRevaluationApplication,
    deleteRevaluationApplication,
    reconcileRevaluationPayments,
    attachRevaluationPayment,
    unlinkRevaluationPayment,
    issueRevaluationAcknowledgement,
    voidRevaluationAcknowledgement,
    hideRevaluationAcknowledgement,
    fetchLocalLlmStatus,
    selectLocalLlmModel,
    askLocalLlm,
    sendAiChatMessage,
    fetchAiConversations,
    createAiConversation,
    fetchAiConversationMessages,
    deleteAiConversation,
    submitAiMessageFeedback,
    fetchAiRagDocuments,
    indexAiRagDocument,
    deleteAiRagDocument,
    fetchAiSchema,
    fetchLocalLlmMemories,
    saveLocalLlmMemory,
    deleteLocalLlmMemory,
    fetchLocalLlmKnowledge,
    researchExternalTopic,
    runAutonomousWebLearning,
    deleteLocalLlmKnowledge,
    fetchDailySummary,
    fetchAutomationRuns,
    fetchAutomationRunDetail,
    runAutomationAutoCheck,
    undoAutomationRun,
    fetchAutomationSettings,
    saveAutomationSettings,
    bulkApplyStudentPatches,
    saveManualResults,
    aknuJob,
    runAknuSync,
    runSelectedAknuSync,
    cancelAknuSync,
    fetchSingleStudentFromAknu,
    lookupAknuLive,
    saveAknuLookupToRecords,
    toast,
    showToast,
  };

  return <RecordsContext.Provider value={value}>{children}</RecordsContext.Provider>;
};

export function useRecords(): RecordsContextValue {
  const ctx = useContext(RecordsContext);
  if (!ctx) throw new Error('useRecords must be used within RecordsProvider');
  return ctx;
}
