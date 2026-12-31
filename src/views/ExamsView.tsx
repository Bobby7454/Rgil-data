import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ExamAcknowledgementModal } from '../components/ExamAcknowledgementModal';
import { ExamCandidatesPanel } from '../components/ExamCandidatesPanel';
import { ExamNotificationsPanel } from '../components/ExamNotificationsPanel';
import { ExamFeesView } from './ExamFeesView';
import { useRecords } from '../context/RecordsContext';
import { useRouteRestoration } from '../hooks/useRouteRestoration';
import { parseEnumParam } from '../utils/navigationState';
import {
  formatAckDateTime,
  loadPrintedAckIds,
  stripBbaFromText,
  subscribePrintedAcks,
} from '../utils/acknowledgementFormat';
import {
  courseKeyOf,
  defaultBatchForCourse,
  generateBatchOptionsForCourse,
  isBatchValidForCourse,
  totalSemestersForCourse,
} from '../data/aknuCatalog';
import {
  exportNotificationDdReportExcel,
  exportRevaluationCsv,
  exportRevaluationExcel,
} from '../utils/spreadsheet';
import type {
  ExamAcknowledgementRecord,
  ExamNotificationCandidatesResponse,
  ExamPaperSlot,
  ExamScheduleRecord,
  NotificationDdReport,
  ParsedTimetableCandidate,
  PaymentCleanupReport,
  ReadyAckPreviewResult,
  RevaluationAcknowledgementRecord,
  RevaluationApplicationRecord,
  RevaluationDashboardResponse,
  RevaluationExamEligibilityItem,
  RevaluationSelectedPaper,
  RevaluationSemesterWindowItem,
} from '../types/academic';

export type ExamHubSection =
  | 'notifications'
  | 'candidates'
  | 'fee-ledger'
  | 'acknowledgements'
  | 'revaluation'
  | 'reports'
  | 'timetables';

const VALID_ACK_STATUSES = ['ALL', 'Issued', 'Voided', 'Partial'] as const;
const VALID_TT_TABS = ['tracker', 'turnaround', 'upload'] as const;
const VALID_TT_COURSES = ['ALL', 'B.A. LL.B. (5-Year)', 'LL.B. (3-Year)'] as const;
const VALID_TT_STATUSES = ['ALL', 'Scheduled', 'Completed', 'Results Declared'] as const;
const VALID_TT_SORTS = ['semester', 'slowest', 'fastest', 'recent'] as const;

const ROMAN_SEM = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
const SAMPLE_TIMETABLE_URL =
  '/assets/aistudio/Revised_LAW_VII___IX_SEM_TT_2026__1__compressed_89e69d98.pdf';

interface StagingCandidate {
  key: string;
  selected: boolean;
  pageNumber: number;
  title: string;
  course: string;
  batch: string;
  semester: number | '';
  academicYear: string;
  examSession: string;
  examTime: string;
  regulationWef: string;
  timetableDate: string;
  firstExamDate: string;
  lastExamDate: string;
  resultDeclarationDate: string;
  notes: string;
  papers: ExamPaperSlot[];
  matchedStudentCount: number;
  needsReview: boolean;
  warnings: string[];
  existingExamId?: string;
  existingRevisionNumber?: number;
  existingLastExamDate?: string;
  replaceExisting: boolean;
  revisionNote: string;
}

function formatDisplayDate(iso: string): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '—';
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function diffDaysFromToday(iso: string): number | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const todayIso = new Date().toISOString().slice(0, 10);
  const t1 = Date.parse(`${iso}T00:00:00Z`);
  const t2 = Date.parse(`${todayIso}T00:00:00Z`);
  if (Number.isNaN(t1) || Number.isNaN(t2)) return null;
  return Math.round((t2 - t1) / 86_400_000);
}

function computeDaysBetween(startIso: string, endIso: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startIso) || !/^\d{4}-\d{2}-\d{2}$/.test(endIso)) return null;
  const t1 = Date.parse(`${startIso}T00:00:00Z`);
  const t2 = Date.parse(`${endIso}T00:00:00Z`);
  if (Number.isNaN(t1) || Number.isNaN(t2)) return null;
  return Math.round((t2 - t1) / 86_400_000);
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export const ExamsView: React.FC<{ initialSection?: ExamHubSection }> = ({
  initialSection = 'notifications',
}) => {
  const {
    activeStudents,
    results,
    examSchedules,
    examNotifications,
    batchSemesterProgress,
    examFees,
    examFeesLastSynced,
    hasPermission,
    parseExamTimetable,
    saveExamSchedules,
    syncExamsFromStoredResults,
    updateExamSchedule,
    deleteExamSchedule,
    fetchExamTimetableFile,
    fetchNotificationCandidates,
    fetchPaymentCleanupReport,
    dismissPaymentCleanupBanner,
    reconcileNotificationPayments,
    previewReadyAcknowledgements,
    issueReadyAcknowledgements,
    issueExamAcknowledgement,
    voidExamAcknowledgement,
    reissueAckWithRegNo,
    hideDraftAcknowledgement,
    fetchNotificationDdReport,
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
    currentRoute,
    historyState,
    navigationNonce,
    navigate,
    updateRouteQuery,
    consumeRowHighlight,
    resetRouteFilters,
    goBack,
    showToast,
  } = useRecords();

  const canManage =
    hasPermission('canEdit') || hasPermission('canAdd') || hasPermission('canBulkUpload');
  const canEdit = hasPermission('canEdit');
  const canDelete = hasPermission('canDelete') || hasPermission('canEdit');
  const canSyncResults =
    hasPermission('canEdit') || hasPermission('canAknuSync') || hasPermission('canBulkUpload');

  const hubSection: ExamHubSection =
    currentRoute.page === 'exams' ? currentRoute.examSection : initialSection;
  const qObj = currentRoute.query;

  const preferredNotificationId = useMemo(() => {
    if (examNotifications.length === 0) return '';
    return (examNotifications.find((n) => n.status === 'open') || examNotifications[0]).id;
  }, [examNotifications]);

  const selectedNotificationId = useMemo(() => {
    if (qObj.notif && examNotifications.some((n) => n.id === qObj.notif)) {
      return qObj.notif;
    }
    return qObj.notif || preferredNotificationId;
  }, [examNotifications, preferredNotificationId, qObj.notif]);

  const handleSelectNotification = useCallback(
    (nextId: string) => {
      updateRouteQuery({
        ...qObj,
        notif: nextId || undefined,
        sp: undefined,
      });
    },
    [qObj, updateRouteQuery],
  );

  const [cleanupReport, setCleanupReport] = useState<PaymentCleanupReport | null>(null);
  const [dismissingCleanup, setDismissingCleanup] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchPaymentCleanupReport()
      .then((rep) => {
        if (!cancelled) setCleanupReport(rep);
      })
      .catch(() => {
        // ignore quietly
      });
    return () => {
      cancelled = true;
    };
  }, [fetchPaymentCleanupReport]);

  const handleDismissCleanupBanner = async () => {
    setDismissingCleanup(true);
    try {
      const updated = await dismissPaymentCleanupBanner();
      setCleanupReport(updated);
    } catch {
      // handled in context
    } finally {
      setDismissingCleanup(false);
    }
  };

  // Keep Candidates tab mounted once visited + remember its active filters across tab switches
  const [candidatesMounted, setCandidatesMounted] = useState(
    () => hubSection === 'candidates',
  );
  const lastCandidatesQueryRef = useRef<Record<string, string>>({});
  useEffect(() => {
    if (hubSection === 'candidates') {
      setCandidatesMounted(true);
      const saved: Record<string, string> = {};
      for (const key of ['notif', 'tab', 'prog', 'batch', 'status', 'show', 'q', 'sp']) {
        const val = qObj[key];
        if (val) saved[key] = val;
      }
      lastCandidatesQueryRef.current = saved;
    }
  }, [hubSection, qObj]);

  // Acknowledgements sub-tab state (URL-synced)
  const [ackPayload, setAckPayload] = useState<ExamNotificationCandidatesResponse | null>(null);
  const [loadingAcks, setLoadingAcks] = useState(false);
  const [printedAckIds, setPrintedAckIds] = useState<Set<string>>(() => loadPrintedAckIds());
  const lastAckSilentAtRef = useRef<number>(0);

  useEffect(() => {
    return subscribePrintedAcks(() => {
      setPrintedAckIds(loadPrintedAckIds());
    });
  }, []);

  const ackStatusFilter =
    hubSection === 'acknowledgements'
      ? parseEnumParam(qObj.status, VALID_ACK_STATUSES, 'ALL')
      : 'ALL';
  const ackSearch = hubSection === 'acknowledgements' ? qObj.q || '' : '';
  const [ackSearchInput, setAckSearchInput] = useState(ackSearch);
  const ackModalId = hubSection === 'acknowledgements' ? qObj.ackId || '' : '';
  const showHiddenAcks = hubSection === 'acknowledgements' && qObj.hidden === '1';
  const [hideDraftTarget, setHideDraftTarget] = useState<ExamAcknowledgementRecord | null>(null);
  const [hideDraftReason, setHideDraftReason] = useState('');
  const [hideDraftError, setHideDraftError] = useState('');
  const [hidingDraft, setHidingDraft] = useState(false);
  const [reissueRegNoModal, setReissueRegNoModal] = useState<{
    ack: ExamAcknowledgementRecord;
    reason: string;
  } | null>(null);
  const [reissuingWithRegNo, setReissuingWithRegNo] = useState(false);
  const [readyAckPreview, setReadyAckPreview] = useState<ReadyAckPreviewResult | null>(null);
  const [loadingReadyAckPreview, setLoadingReadyAckPreview] = useState(false);
  const [issuingAllReady, setIssuingAllReady] = useState(false);
  const [issueAllReadyReason, setIssueAllReadyReason] = useState('');

  // University DD Report state
  const [ddReport, setDdReport] = useState<NotificationDdReport | null>(null);
  const [loadingDdReport, setLoadingDdReport] = useState(false);
  const [ddReportError, setDdReportError] = useState('');

  useEffect(() => {
    setAckSearchInput((prev) => (prev.trim() === ackSearch ? prev : ackSearch));
  }, [ackSearch, navigationNonce]);

  const selectedAckModal = useMemo<ExamAcknowledgementRecord | null>(() => {
    if (!ackModalId || !ackPayload?.acknowledgements) return null;
    return ackPayload.acknowledgements.find((a) => a.id === ackModalId) || null;
  }, [ackModalId, ackPayload?.acknowledgements]);

  const commitAckQuery = useCallback(
    (
      patch: Record<string, string | number | boolean | null | undefined>,
      opts?: { push?: boolean; highlightId?: string },
    ) => {
      updateRouteQuery(
        {
          notif: qObj.notif || (selectedNotificationId || undefined),
          status: ackStatusFilter !== 'ALL' ? ackStatusFilter : undefined,
          q: ackSearch || undefined,
          ackId: ackModalId || undefined,
          hidden: showHiddenAcks ? '1' : undefined,
          ...patch,
        },
        opts,
      );
    },
    [
      ackModalId,
      ackSearch,
      ackStatusFilter,
      qObj.notif,
      selectedNotificationId,
      showHiddenAcks,
      updateRouteQuery,
    ],
  );

  const loadAcknowledgementsForSelected = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!selectedNotificationId) {
        setAckPayload(null);
        return;
      }
      if (!opts?.silent) setLoadingAcks(true);
      try {
        lastAckSilentAtRef.current = Date.now();
        const resp = await fetchNotificationCandidates(selectedNotificationId, {
          includeHidden: showHiddenAcks,
        });
        setAckPayload((prev) => (prev === resp ? prev : resp));
      } catch {
        // toast handled in context
      } finally {
        if (!opts?.silent) setLoadingAcks(false);
      }
    },
    [fetchNotificationCandidates, selectedNotificationId, showHiddenAcks],
  );

  useEffect(() => {
    if (hubSection === 'acknowledgements' && selectedNotificationId) {
      void loadAcknowledgementsForSelected();
    }
  }, [hubSection, loadAcknowledgementsForSelected, selectedNotificationId]);

  const loadDdReportForSelected = useCallback(async () => {
    if (!selectedNotificationId) {
      setDdReport(null);
      return;
    }
    setLoadingDdReport(true);
    setDdReportError('');
    try {
      const report = await fetchNotificationDdReport(selectedNotificationId);
      setDdReport(report);
    } catch (err) {
      setDdReportError(
        err instanceof Error ? err.message : 'Unable to load University DD report.',
      );
    } finally {
      setLoadingDdReport(false);
    }
  }, [fetchNotificationDdReport, selectedNotificationId]);

  useEffect(() => {
    if (hubSection === 'reports' && selectedNotificationId) {
      void loadDdReportForSelected();
    }
  }, [hubSection, loadDdReportForSelected, selectedNotificationId]);

  useEffect(() => {
    if (hubSection !== 'acknowledgements' || !selectedNotificationId) return;
    const silentCheck = (minIntervalMs: number) => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (Date.now() - lastAckSilentAtRef.current < minIntervalMs) return;
      void loadAcknowledgementsForSelected({ silent: true });
    };
    const onFocus = () => silentCheck(1000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') silentCheck(1000);
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const timer = window.setInterval(() => silentCheck(4500), 5000);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(timer);
    };
  }, [hubSection, loadAcknowledgementsForSelected, selectedNotificationId]);

  useRouteRestoration({
    routeKey: 'exams/acknowledgements',
    ready: hubSection === 'acknowledgements' && !loadingAcks && ackPayload !== null,
    historyState,
    navigationNonce,
    onConsumeHighlight: consumeRowHighlight,
  });

  const studentLookupById = useMemo(() => {
    const map = new Map<string, { fullName: string; course: string; batch: string }>();
    for (const s of activeStudents) {
      map.set(s.id, { fullName: s.fullName, course: s.course, batch: s.batch });
    }
    return map;
  }, [activeStudents]);

  const filteredAcknowledgements = useMemo(() => {
    const list = ackPayload?.acknowledgements || [];
    const q = ackSearch.trim().toLowerCase();
    return list
      .filter((a) => {
        if (ackStatusFilter === 'Issued' && a.status !== 'Issued') return false;
        if (ackStatusFilter === 'Voided' && a.status !== 'Voided') return false;
        if (ackStatusFilter === 'Partial' && !a.isPartial) return false;
        if (q) {
          const stu = studentLookupById.get(a.studentId);
          const hay = `${a.acknowledgementNo} ${a.rollNo} ${stu?.fullName || ''} ${a.receiptNos.join(' ')} ${a.transactionIds.join(' ')}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const cmp = String(b.issuedAt || '').localeCompare(String(a.issuedAt || ''));
        if (cmp !== 0) return cmp;
        return String(b.acknowledgementNo || '').localeCompare(String(a.acknowledgementNo || ''));
      });
  }, [ackPayload?.acknowledgements, ackSearch, ackStatusFilter, studentLookupById]);

  const readyToIssueCandidates = useMemo(() => {
    return (ackPayload?.combined || []).filter(
      (c) =>
        c.overallStatus === 'Paid' &&
        !c.acknowledgement &&
        !c.voidedAcknowledgement &&
        !c.autoIssueBlockedReason &&
        Boolean(c.readyToIssueReason),
    );
  }, [ackPayload?.combined]);

  const autoIssueBlockedCount = useMemo(() => {
    return (ackPayload?.combined || []).filter(
      (c) => Boolean(c.autoIssueBlockedReason) && !c.acknowledgement,
    ).length;
  }, [ackPayload?.combined]);

  // Revaluation sub-tab state
  const [revalExams, setRevalExams] = useState<RevaluationExamEligibilityItem[]>([]);
  const [loadingRevalExams, setLoadingRevalExams] = useState(false);
  const [revalDashboard, setRevalDashboard] = useState<RevaluationDashboardResponse | null>(null);
  const [loadingRevalDash, setLoadingRevalDash] = useState(false);
  const [revalStatusFilter, setRevalStatusFilter] = useState<
    'ALL' | 'Applied' | 'Paid' | 'Acknowledged'
  >('ALL');
  const [revalSearchInput, setRevalSearchInput] = useState('');
  const [revalShowHiddenAcks, setRevalShowHiddenAcks] = useState(false);
  const revalAckModalId = hubSection === 'revaluation' ? qObj.rvAckId || '' : '';

  const [revalCandidateQuery, setRevalCandidateQuery] = useState('');
  const [revalSelectedStudentId, setRevalSelectedStudentId] = useState('');
  const [revalSemesterFilter, setRevalSemesterFilter] = useState<number | 'ALL'>('ALL');
  const [revalSelectedPapers, setRevalSelectedPapers] = useState<RevaluationSelectedPaper[]>([]);
  const [revalNotes, setRevalNotes] = useState('');
  const [savingRevalApp, setSavingRevalApp] = useState(false);
  const [reconcilingReval, setReconcilingReval] = useState(false);
  const [detectingRevalFromResults, setDetectingRevalFromResults] = useState(false);

  const [revalAttachTargetId, setRevalAttachTargetId] = useState<string | null>(null);
  const [revalAttachFeeId, setRevalAttachFeeId] = useState('');
  const [revalAttachAmount, setRevalAttachAmount] = useState('');
  const [revalAttachReason, setRevalAttachReason] = useState('');
  const [revalUnlinkReason, setRevalUnlinkReason] = useState('');
  const [busyRevalAttach, setBusyRevalAttach] = useState(false);

  const [revalWithdrawTarget, setRevalWithdrawTarget] = useState<RevaluationApplicationRecord | null>(
    null,
  );
  const [revalWithdrawReason, setRevalWithdrawReason] = useState('');
  const [busyRevalWithdraw, setBusyRevalWithdraw] = useState(false);

  const [revalHideAckTarget, setRevalHideAckTarget] =
    useState<RevaluationAcknowledgementRecord | null>(null);
  const [revalHideAckReason, setRevalHideAckReason] = useState('');
  const [busyRevalHideAck, setBusyRevalHideAck] = useState(false);

  const lastRevalSilentAtRef = useRef<number>(0);

  const activeRevalNotificationId = useMemo(() => {
    if (selectedNotificationId) {
      if (revalExams.length === 0 || revalExams.some((e) => e.notification.id === selectedNotificationId)) {
        return selectedNotificationId;
      }
    }
    const released = revalExams.find((e) => e.resultsReleased);
    return released?.notification.id || revalExams[0]?.notification.id || '';
  }, [revalExams, selectedNotificationId]);

  const commitRevalQuery = useCallback(
    (
      patch: Record<string, string | number | boolean | null | undefined>,
      opts?: { push?: boolean; highlightId?: string },
    ) => {
      updateRouteQuery(
        {
          notif: qObj.notif || activeRevalNotificationId || undefined,
          rvAckId: revalAckModalId || undefined,
          ...patch,
        },
        opts,
      );
    },
    [activeRevalNotificationId, qObj.notif, revalAckModalId, updateRouteQuery],
  );

  const loadRevaluationData = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!opts?.silent) setLoadingRevalExams(true);
      try {
        lastRevalSilentAtRef.current = Date.now();
        const list = await fetchRevaluationExams();
        setRevalExams(list);
        const targetId =
          selectedNotificationId && list.some((e) => e.notification.id === selectedNotificationId)
            ? selectedNotificationId
            : (list.find((e) => e.resultsReleased) || list[0])?.notification.id || '';
        if (targetId) {
          if (!opts?.silent) setLoadingRevalDash(true);
          try {
            const dash = await fetchRevaluationDashboard(targetId, {
              includeHidden: revalShowHiddenAcks,
            });
            setRevalDashboard(dash);
          } finally {
            if (!opts?.silent) setLoadingRevalDash(false);
          }
        } else {
          setRevalDashboard(null);
        }
      } catch {
        // toast handled in context
      } finally {
        if (!opts?.silent) setLoadingRevalExams(false);
      }
    },
    [fetchRevaluationDashboard, fetchRevaluationExams, revalShowHiddenAcks, selectedNotificationId],
  );

  useEffect(() => {
    if (hubSection === 'revaluation') {
      void loadRevaluationData();
    }
  }, [hubSection, loadRevaluationData]);

  useEffect(() => {
    if (hubSection !== 'revaluation' || !activeRevalNotificationId) return;
    const silentCheck = (minIntervalMs: number) => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (Date.now() - lastRevalSilentAtRef.current < minIntervalMs) return;
      void loadRevaluationData({ silent: true });
    };
    const onFocus = () => silentCheck(1200);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') silentCheck(1200);
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const timer = window.setInterval(() => silentCheck(4500), 5000);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(timer);
    };
  }, [activeRevalNotificationId, hubSection, loadRevaluationData]);

  useRouteRestoration({
    routeKey: 'exams/revaluation',
    ready: hubSection === 'revaluation' && !loadingRevalExams && !loadingRevalDash,
    historyState,
    navigationNonce,
    onConsumeHighlight: consumeRowHighlight,
  });

  const revalSelectedCandidate = useMemo(() => {
    if (!revalDashboard || !revalSelectedStudentId) return null;
    return revalDashboard.candidates.find((c) => c.studentId === revalSelectedStudentId) || null;
  }, [revalDashboard, revalSelectedStudentId]);

  const revalFilteredCandidates = useMemo(() => {
    if (!revalDashboard) return [];
    const q = revalCandidateQuery.trim().toLowerCase();
    const list = revalDashboard.candidates || [];
    if (!q) return list.slice(0, 30);
    return list
      .filter(
        (c) =>
          c.regNo.toLowerCase().includes(q) ||
          c.fullName.toLowerCase().includes(q) ||
          c.batch.toLowerCase().includes(q),
      )
      .slice(0, 30);
  }, [revalCandidateQuery, revalDashboard]);

  const selectCandidateForReval = useCallback(
    (studentId: string) => {
      setRevalSelectedStudentId(studentId);
      setRevalSemesterFilter('ALL');
      const existing = revalDashboard?.applications.find((a) => a.studentId === studentId);
      if (existing) {
        setRevalSelectedPapers(existing.selectedPapers || []);
        setRevalNotes(existing.notes || '');
      } else {
        setRevalSelectedPapers([]);
        setRevalNotes('');
      }
    },
    [revalDashboard?.applications],
  );

  const filteredRevalApplications = useMemo(() => {
    const apps = revalDashboard?.applications || [];
    const q = revalSearchInput.trim().toLowerCase();
    return apps.filter((app) => {
      if (revalStatusFilter !== 'ALL' && app.status !== revalStatusFilter) return false;
      if (q) {
        const hay = `${app.rollNo} ${app.fullName} ${app.course} ${app.acknowledgementNo} ${app.receiptNos.join(' ')} ${app.transactionIds.join(' ')} ${app.selectedPapers.map((p) => `${p.paperCode} ${p.paperName}`).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [revalDashboard?.applications, revalSearchInput, revalStatusFilter]);

  const selectedRevalAckModal = useMemo<RevaluationAcknowledgementRecord | null>(() => {
    if (!revalAckModalId || !revalDashboard?.acknowledgements) return null;
    return revalDashboard.acknowledgements.find((a) => a.id === revalAckModalId) || null;
  }, [revalAckModalId, revalDashboard?.acknowledgements]);

  const revalAttachTarget = useMemo(() => {
    if (!revalAttachTargetId || !revalDashboard?.applications) return null;
    return revalDashboard.applications.find((a) => a.id === revalAttachTargetId) || null;
  }, [revalAttachTargetId, revalDashboard?.applications]);

  const revalWindowByKey = useMemo(() => {
    const map = new Map<string, RevaluationSemesterWindowItem>();
    for (const w of revalDashboard?.semesterWindows || []) {
      map.set(`${w.courseKey}|${w.semester}`, w);
    }
    return map;
  }, [revalDashboard?.semesterWindows]);

  const hasExpiredSelection = useMemo(() => {
    if (!revalSelectedCandidate) return false;
    const cKey = courseKeyOf(revalSelectedCandidate.course, revalSelectedCandidate.regNo);
    return revalSelectedPapers.some((sp) => {
      const win = revalWindowByKey.get(`${cKey}|${sp.semester}`);
      return Boolean(win && win.windowStatus !== 'Open');
    });
  }, [revalSelectedCandidate, revalSelectedPapers, revalWindowByKey]);

  const activeTab =
    hubSection === 'timetables'
      ? parseEnumParam(qObj.tab, VALID_TT_TABS, 'tracker')
      : 'tracker';
  const courseFilter =
    hubSection === 'timetables'
      ? parseEnumParam(qObj.course, VALID_TT_COURSES, 'ALL')
      : 'ALL';
  const batchFilter = hubSection === 'timetables' ? qObj.batch || 'ALL' : 'ALL';
  const statusFilter =
    hubSection === 'timetables'
      ? parseEnumParam(qObj.status, VALID_TT_STATUSES, 'ALL')
      : 'ALL';
  const turnaroundSort =
    hubSection === 'timetables'
      ? parseEnumParam(qObj.tsort, VALID_TT_SORTS, 'semester')
      : 'semester';
  const expandedExamId = hubSection === 'timetables' ? qObj.expId || null : null;
  const docPreviewId = hubSection === 'timetables' ? qObj.docId || '' : '';

  const commitTimetableQuery = useCallback(
    (
      patch: Record<string, string | number | boolean | null | undefined>,
      opts?: { push?: boolean; highlightId?: string },
    ) => {
      updateRouteQuery(
        {
          tab: activeTab !== 'tracker' ? activeTab : undefined,
          course: courseFilter !== 'ALL' ? courseFilter : undefined,
          batch: batchFilter !== 'ALL' ? batchFilter : undefined,
          status: statusFilter !== 'ALL' ? statusFilter : undefined,
          tsort: turnaroundSort !== 'semester' ? turnaroundSort : undefined,
          expId: expandedExamId || undefined,
          docId: docPreviewId || undefined,
          ...patch,
        },
        opts,
      );
    },
    [
      activeTab,
      batchFilter,
      courseFilter,
      docPreviewId,
      expandedExamId,
      statusFilter,
      turnaroundSort,
      updateRouteQuery,
    ],
  );

  const setActiveTab = (next: 'tracker' | 'turnaround' | 'upload') => {
    commitTimetableQuery({ tab: next !== 'tracker' ? next : undefined });
  };

  useRouteRestoration({
    routeKey: 'exams/timetables',
    ready: hubSection === 'timetables',
    historyState,
    navigationNonce,
    onConsumeHighlight: consumeRowHighlight,
  });

  const [resultDateDrafts, setResultDateDrafts] = useState<Record<string, string>>({});
  const [savingExamId, setSavingExamId] = useState<string | null>(null);
  const [syncingResults, setSyncingResults] = useState(false);
  const [previewDoc, setPreviewDoc] = useState<{
    examId: string;
    url: string;
    mimeType: string;
    fileName: string;
  } | null>(null);

  // Timetable upload & revision staging state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const reviseInputRef = useRef<HTMLInputElement | null>(null);
  const [revisingTargetExam, setRevisingTargetExam] = useState<ExamScheduleRecord | null>(null);
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState('');
  const [parserMeta, setParserMeta] = useState<{
    fileName: string;
    parserUsed: string;
    pageCount: number;
  } | null>(null);
  const [sourceFileArchive, setSourceFileArchive] = useState<{
    fileName: string;
    mimeType: string;
    dataBase64: string;
  } | null>(null);
  const [staging, setStaging] = useState<StagingCandidate[]>([]);
  const [savingStaged, setSavingStaged] = useState(false);

  // Manual entry drawer state
  const [showManualForm, setShowManualForm] = useState(false);
  const [manualForm, setManualForm] = useState({
    course: 'B.A. LL.B. (5-Year)',
    batch: defaultBatchForCourse('B.A. LL.B. (5-Year)'),
    semester: 7,
    academicYear: '',
    examSession: '',
    examTime: '',
    firstExamDate: '',
    lastExamDate: '',
    resultDeclarationDate: '',
    notes: '',
  });
  const [savingManual, setSavingManual] = useState(false);

  // Compute live results coverage per (course|batch|semester)
  const resultCoverageMap = useMemo(() => {
    const batchTotals = new Map<string, Set<string>>();
    const stuById = new Map<string, { course: string; batch: string; id: string }>();
    const stuByReg = new Map<string, { course: string; batch: string; id: string }>();

    for (const s of activeStudents) {
      if (!s.course || !s.batch) continue;
      const key = `${s.course}|${s.batch}`;
      let set = batchTotals.get(key);
      if (!set) {
        set = new Set<string>();
        batchTotals.set(key, set);
      }
      set.add(s.id);
      const info = { course: s.course, batch: s.batch, id: s.id };
      stuById.set(s.id, info);
      stuByReg.set(s.regNo, info);
    }

    const semFetched = new Map<string, Set<string>>();
    for (const r of results) {
      const stu = stuById.get(r.studentId) || stuByReg.get(r.regNo);
      if (!stu) continue;
      const k = `${stu.course}|${stu.batch}|${r.semester}`;
      let set = semFetched.get(k);
      if (!set) {
        set = new Set<string>();
        semFetched.set(k, set);
      }
      set.add(stu.id);
    }

    return {
      getCoverage: (course: string, batch: string, semester: number) => {
        const total = batchTotals.get(`${course}|${batch}`)?.size || 0;
        const fetched = semFetched.get(`${course}|${batch}|${semester}`)?.size || 0;
        return { fetched, total };
      },
    };
  }, [activeStudents, results]);

  // Index existing schedules by (course|batch|semester) for live revision matching
  const existingByTuple = useMemo(() => {
    const map = new Map<string, ExamScheduleRecord>();
    for (const e of examSchedules) {
      const key = `${e.course}|${e.batch}|${e.semester}`;
      if (!map.has(key)) map.set(key, e);
    }
    return map;
  }, [examSchedules]);

  const existingBatchesByCourse = useMemo(() => {
    const map: Record<string, string[]> = {
      'B.A. LL.B. (5-Year)': [],
      'LL.B. (3-Year)': [],
    };
    const seen = {
      'B.A. LL.B. (5-Year)': new Set<string>(),
      'LL.B. (3-Year)': new Set<string>(),
    };
    for (const s of activeStudents) {
      if (s.course in seen && s.batch) seen[s.course as keyof typeof seen].add(s.batch);
    }
    for (const e of examSchedules) {
      if (e.course in seen && e.batch) seen[e.course as keyof typeof seen].add(e.batch);
    }
    map['B.A. LL.B. (5-Year)'] = generateBatchOptionsForCourse(
      'B.A. LL.B. (5-Year)',
      Array.from(seen['B.A. LL.B. (5-Year)']),
    );
    map['LL.B. (3-Year)'] = generateBatchOptionsForCourse(
      'LL.B. (3-Year)',
      Array.from(seen['LL.B. (3-Year)']),
    );
    return map;
  }, [activeStudents, examSchedules]);

  const filterBatchOptions = useMemo(() => {
    if (courseFilter !== 'ALL') {
      return existingBatchesByCourse[courseFilter] || [];
    }
    return Array.from(
      new Set([
        ...examSchedules.map((e) => e.batch),
        ...activeStudents.map((s) => s.batch),
      ]),
    )
      .filter(Boolean)
      .sort((a, b) => b.localeCompare(a));
  }, [courseFilter, existingBatchesByCourse, examSchedules, activeStudents]);

  const filteredExams = useMemo(() => {
    return examSchedules.filter((e) => {
      if (courseFilter !== 'ALL' && e.course !== courseFilter) return false;
      if (batchFilter !== 'ALL' && e.batch !== batchFilter) return false;
      if (statusFilter !== 'ALL' && e.status !== statusFilter) return false;
      return true;
    });
  }, [examSchedules, courseFilter, batchFilter, statusFilter]);

  const kpis = useMemo(() => {
    const declared = examSchedules.filter(
      (e) => e.status === 'Results Declared' && e.daysToResult !== null,
    );
    const awaiting = examSchedules.filter((e) => e.status === 'Completed');
    const scheduled = examSchedules.filter((e) => e.status === 'Scheduled');
    const avgDays =
      declared.length > 0
        ? Math.round(
            declared.reduce((sum, e) => sum + (e.daysToResult ?? 0), 0) / declared.length,
          )
        : null;
    const minDays =
      declared.length > 0 ? Math.min(...declared.map((e) => e.daysToResult ?? 0)) : null;
    const maxDays =
      declared.length > 0 ? Math.max(...declared.map((e) => e.daysToResult ?? 0)) : null;
    const revisedTotal = examSchedules.filter((e) => (e.revisionNumber || 1) > 1).length;
    return {
      total: examSchedules.length,
      declaredCount: declared.length,
      awaitingCount: awaiting.length,
      scheduledCount: scheduled.length,
      revisedTotal,
      avgDays,
      minDays,
      maxDays,
    };
  }, [examSchedules]);

  // Semester-wise turnaround aggregations (answers: "which semester took how many days to publish results")
  const semesterTurnaroundSummary = useMemo(() => {
    const scoped = examSchedules.filter((e) => {
      if (courseFilter !== 'ALL' && e.course !== courseFilter) return false;
      if (batchFilter !== 'ALL' && e.batch !== batchFilter) return false;
      return true;
    });

    const bySem = new Map<
      number,
      {
        semester: number;
        totalCycles: number;
        declaredCycles: number;
        daysList: number[];
        waitingList: number[];
      }
    >();

    for (const e of scoped) {
      const cur = bySem.get(e.semester) || {
        semester: e.semester,
        totalCycles: 0,
        declaredCycles: 0,
        daysList: [],
        waitingList: [],
      };
      cur.totalCycles++;
      if (e.daysToResult !== null) {
        cur.declaredCycles++;
        cur.daysList.push(e.daysToResult);
      } else {
        const elapsed = diffDaysFromToday(e.lastExamDate);
        if (elapsed !== null && elapsed >= 0) cur.waitingList.push(elapsed);
      }
      bySem.set(e.semester, cur);
    }

    const semCards = Array.from(bySem.values())
      .sort((a, b) => a.semester - b.semester)
      .map((s) => ({
        semester: s.semester,
        totalCycles: s.totalCycles,
        declaredCycles: s.declaredCycles,
        avgDays:
          s.daysList.length > 0
            ? Math.round(s.daysList.reduce((sum, d) => sum + d, 0) / s.daysList.length)
            : null,
        minDays: s.daysList.length > 0 ? Math.min(...s.daysList) : null,
        maxDays: s.daysList.length > 0 ? Math.max(...s.daysList) : null,
        maxWaiting: s.waitingList.length > 0 ? Math.max(...s.waitingList) : null,
      }));

    const rows = [...scoped].sort((a, b) => {
      if (turnaroundSort === 'slowest') {
        const ad = a.daysToResult ?? -1;
        const bd = b.daysToResult ?? -1;
        return bd - ad || a.semester - b.semester;
      }
      if (turnaroundSort === 'fastest') {
        const ad = a.daysToResult ?? 99999;
        const bd = b.daysToResult ?? 99999;
        return ad - bd || a.semester - b.semester;
      }
      if (turnaroundSort === 'recent') {
        return b.lastExamDate.localeCompare(a.lastExamDate);
      }
      return a.semester - b.semester || b.lastExamDate.localeCompare(a.lastExamDate);
    });

    const maxBarDays = Math.max(
      30,
      ...rows.map((e) => {
        if (e.daysToResult !== null) return e.daysToResult;
        const elapsed = diffDaysFromToday(e.lastExamDate);
        return elapsed !== null && elapsed > 0 ? elapsed : 0;
      }),
    );

    return { semCards, rows, maxBarDays };
  }, [batchFilter, courseFilter, examSchedules, turnaroundSort]);

  const hydrateStagingFromCandidates = (
    candidates: ParsedTimetableCandidate[],
    fileName: string,
    parserUsed: string,
    pageCount: number,
    explicitTarget?: ExamScheduleRecord | null,
  ) => {
    setParserMeta({ fileName, parserUsed, pageCount });
    setStaging(
      candidates.map((c, idx) => {
        const useTarget = explicitTarget && candidates.length === 1 ? explicitTarget : null;
        const effectiveCourse = useTarget?.course || c.course;
        const effectiveBatch = useTarget?.batch || c.batch;
        const effectiveSem = useTarget?.semester ?? c.semester ?? '';

        const tupleMatch =
          !useTarget && effectiveCourse && effectiveBatch && typeof effectiveSem === 'number'
            ? existingByTuple.get(`${effectiveCourse}|${effectiveBatch}|${effectiveSem}`)
            : undefined;

        const matchedExistingId = useTarget?.id || c.existingExamId || tupleMatch?.id;
        const matchedExistingRev =
          useTarget?.revisionNumber || c.existingRevisionNumber || tupleMatch?.revisionNumber;
        const matchedExistingLast =
          useTarget?.lastExamDate || c.existingLastExamDate || tupleMatch?.lastExamDate;

        return {
          key: `cand-${c.pageNumber}-${idx}-${Date.now()}`,
          selected: true,
          pageNumber: c.pageNumber,
          title: c.title,
          course: effectiveCourse,
          batch: effectiveBatch,
          semester: effectiveSem,
          academicYear: c.academicYear || useTarget?.academicYear || '',
          examSession: c.examSession || useTarget?.examSession || '',
          examTime: c.examTime || useTarget?.examTime || '',
          regulationWef: c.regulationWef || useTarget?.regulationWef || '',
          timetableDate: c.timetableDate,
          firstExamDate: c.firstExamDate,
          lastExamDate: c.lastExamDate,
          resultDeclarationDate: useTarget?.resultDeclarationDate || '',
          notes: useTarget?.notes || '',
          papers: c.papers,
          matchedStudentCount: c.matchedStudentCount,
          needsReview: c.needsReview,
          warnings: c.warnings,
          existingExamId: matchedExistingId,
          existingRevisionNumber: matchedExistingRev,
          existingLastExamDate: matchedExistingLast,
          replaceExisting: Boolean(matchedExistingId),
          revisionNote: matchedExistingId ? 'Revised timetable published by university' : '',
        };
      }),
    );
  };

  const runTimetableParse = async (
    fileName: string,
    mimeType: string,
    dataBase64: string,
    targetExam?: ExamScheduleRecord | null,
  ) => {
    setParsing(true);
    setParseError('');
    try {
      const resp = await parseExamTimetable({ fileName, mimeType, dataBase64 });
      setSourceFileArchive({ fileName, mimeType, dataBase64 });
      hydrateStagingFromCandidates(
        resp.candidates || [],
        resp.sourceFileName || fileName,
        resp.parserUsed || 'local-pdf',
        resp.pageCount || 1,
        targetExam,
      );
      setActiveTab('upload');
      const revMatches = (resp.candidates || []).filter((c) => Boolean(c.existingExamId)).length;
      showToast(
        targetExam
          ? `Loaded revised timetable for ${targetExam.batch} Sem ${ROMAN_SEM[targetExam.semester] || targetExam.semester}. Review and save to update to Rev ${(targetExam.revisionNumber || 1) + 1}.`
          : revMatches > 0
            ? `Detected ${resp.candidates.length} schedule(s) (${revMatches} match existing timetables and will update in place).`
            : `Detected ${resp.candidates.length} examination schedule${
                resp.candidates.length === 1 ? '' : 's'
              } offline. Review before saving.`,
      );
    } catch (err) {
      setParseError(err instanceof Error ? err.message : 'Unable to parse timetable file.');
    } finally {
      setParsing(false);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 12 * 1024 * 1024) {
      setParseError('Timetable file exceeds the 12 MB limit.');
      return;
    }
    setRevisingTargetExam(null);
    const buf = await file.arrayBuffer();
    const b64 = arrayBufferToBase64(buf);
    await runTimetableParse(file.name, file.type || 'application/pdf', b64, null);
  };

  const handleReviseFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    const target = revisingTargetExam;
    if (!file || !target) return;
    if (file.size > 12 * 1024 * 1024) {
      showToast('Revised timetable file exceeds the 12 MB limit.');
      return;
    }
    const buf = await file.arrayBuffer();
    const b64 = arrayBufferToBase64(buf);
    await runTimetableParse(file.name, file.type || 'application/pdf', b64, target);
  };

  const triggerReviseUpload = (exam: ExamScheduleRecord) => {
    setRevisingTargetExam(exam);
    reviseInputRef.current?.click();
  };

  const handleLoadSampleTimetable = async () => {
    setParsing(true);
    setParseError('');
    setRevisingTargetExam(null);
    try {
      const res = await fetch(SAMPLE_TIMETABLE_URL);
      if (!res.ok) throw new Error('Sample AKNU timetable PDF could not be loaded.');
      const buf = await res.arrayBuffer();
      const b64 = arrayBufferToBase64(buf);
      await runTimetableParse(
        'Revised_LAW_VII_IX_SEM_TT_2026.pdf',
        'application/pdf',
        b64,
        null,
      );
    } catch (err) {
      setParseError(err instanceof Error ? err.message : 'Failed to load sample timetable.');
      setParsing(false);
    }
  };

  const updateStagingItem = (key: string, patch: Partial<StagingCandidate>) => {
    setStaging((prev) =>
      prev.map((item) => {
        if (item.key !== key) return item;
        const next: StagingCandidate = { ...item, ...patch };
        if (patch.course !== undefined && patch.course !== item.course) {
          if (next.batch && next.course && !isBatchValidForCourse(next.batch, next.course)) {
            next.batch = '';
          }
          const maxSem = next.course ? totalSemestersForCourse(next.course) : 10;
          if (typeof next.semester === 'number' && next.semester > maxSem) {
            next.semester = '';
          }
        }
        // Recalculate matched students and matching existing schedule when tuple changes
        if (
          patch.course !== undefined ||
          patch.batch !== undefined ||
          patch.semester !== undefined
        ) {
          if (next.course && next.batch) {
            next.matchedStudentCount = activeStudents.filter(
              (s) => s.course === next.course && s.batch === next.batch,
            ).length;
          } else {
            next.matchedStudentCount = 0;
          }

          if (next.course && next.batch && typeof next.semester === 'number') {
            const match = existingByTuple.get(`${next.course}|${next.batch}|${next.semester}`);
            next.existingExamId = match?.id;
            next.existingRevisionNumber = match?.revisionNumber;
            next.existingLastExamDate = match?.lastExamDate;
            next.replaceExisting = Boolean(match);
          } else {
            next.existingExamId = undefined;
            next.existingRevisionNumber = undefined;
            next.existingLastExamDate = undefined;
            next.replaceExisting = false;
          }
        }
        return next;
      }),
    );
  };

  const updateStagingPaper = (
    key: string,
    paperIdx: number,
    patch: Partial<ExamPaperSlot>,
  ) => {
    setStaging((prev) =>
      prev.map((item) => {
        if (item.key !== key) return item;
        const nextPapers = item.papers.map((p, i) => (i === paperIdx ? { ...p, ...patch } : p));
        const dates = nextPapers
          .map((p) => p.examDate)
          .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
          .sort();
        return {
          ...item,
          papers: nextPapers,
          firstExamDate: dates[0] || item.firstExamDate,
          lastExamDate: dates[dates.length - 1] || item.lastExamDate,
        };
      }),
    );
  };

  const addStagingPaper = (key: string) => {
    setStaging((prev) =>
      prev.map((item) => {
        if (item.key !== key) return item;
        return {
          ...item,
          papers: [
            ...item.papers,
            {
              sNo: String(item.papers.length + 1),
              examDate: item.lastExamDate || '',
              day: '',
              paperCode: '',
              subject: '',
              maxMarks: 75,
            },
          ],
        };
      }),
    );
  };

  const removeStagingPaper = (key: string, paperIdx: number) => {
    setStaging((prev) =>
      prev.map((item) => {
        if (item.key !== key) return item;
        const nextPapers = item.papers.filter((_, i) => i !== paperIdx);
        const dates = nextPapers
          .map((p) => p.examDate)
          .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
          .sort();
        return {
          ...item,
          papers: nextPapers,
          firstExamDate: dates[0] || item.firstExamDate,
          lastExamDate: dates[dates.length - 1] || item.lastExamDate,
        };
      }),
    );
  };

  const handleSaveStaged = async () => {
    const selected = staging.filter((s) => s.selected);
    if (selected.length === 0) {
      setParseError('Select at least one examination schedule to save.');
      return;
    }

    for (const s of selected) {
      if (!s.course) {
        setParseError(`Page ${s.pageNumber}: Please select the Course before saving.`);
        return;
      }
      if (!s.batch || !isBatchValidForCourse(s.batch, s.course)) {
        setParseError(
          `Page ${s.pageNumber}: Select a valid ${s.course} batch year before saving.`,
        );
        return;
      }
      if (!s.semester || typeof s.semester !== 'number') {
        setParseError(`Page ${s.pageNumber}: Please select the Semester before saving.`);
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s.lastExamDate)) {
        setParseError(
          `Page ${s.pageNumber}: Enter a valid Last Examination Date before saving.`,
        );
        return;
      }
      if (s.resultDeclarationDate) {
        const diff = computeDaysBetween(s.lastExamDate, s.resultDeclarationDate);
        if (diff !== null && diff < 0) {
          setParseError(
            `Page ${s.pageNumber}: Result Declaration Date cannot precede Last Exam Date.`,
          );
          return;
        }
      }
    }

    setSavingStaged(true);
    setParseError('');
    try {
      await saveExamSchedules({
        schedules: selected.map((s) => ({
          existingExamId: s.replaceExisting ? s.existingExamId : undefined,
          replaceExisting: s.replaceExisting,
          revisionNote: s.replaceExisting ? s.revisionNote : undefined,
          title:
            s.title ||
            `${s.course} · Sem ${ROMAN_SEM[Number(s.semester)] || s.semester}${
              s.examSession ? ` · ${s.examSession}` : ''
            }`,
          course: s.course,
          batch: s.batch,
          semester: Number(s.semester),
          academicYear: s.academicYear,
          examSession: s.examSession,
          examTime: s.examTime,
          regulationWef: s.regulationWef,
          timetableDate: s.timetableDate,
          firstExamDate: s.firstExamDate,
          lastExamDate: s.lastExamDate,
          resultDeclarationDate: s.resultDeclarationDate,
          papers: s.papers,
          notes: s.notes,
        })),
        sourceFile: sourceFileArchive,
      });
      setStaging([]);
      setParserMeta(null);
      setSourceFileArchive(null);
      setRevisingTargetExam(null);
      setActiveTab('tracker');
    } catch (err) {
      setParseError(err instanceof Error ? err.message : 'Failed to save examination schedules.');
    } finally {
      setSavingStaged(false);
    }
  };

  const handleSaveManual = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualForm.lastExamDate) {
      showToast('Enter the Last Examination Date.');
      return;
    }
    setSavingManual(true);
    try {
      await saveExamSchedules({
        schedules: [
          {
            title: `${manualForm.course} · Sem ${ROMAN_SEM[manualForm.semester] || manualForm.semester}${
              manualForm.examSession ? ` · ${manualForm.examSession}` : ''
            }`,
            course: manualForm.course,
            batch: manualForm.batch,
            semester: manualForm.semester,
            academicYear: manualForm.academicYear,
            examSession: manualForm.examSession,
            examTime: manualForm.examTime,
            firstExamDate: manualForm.firstExamDate,
            lastExamDate: manualForm.lastExamDate,
            resultDeclarationDate: manualForm.resultDeclarationDate,
            notes: manualForm.notes,
            papers: [],
          },
        ],
      });
      setShowManualForm(false);
      setManualForm((prev) => ({
        ...prev,
        examSession: '',
        firstExamDate: '',
        lastExamDate: '',
        resultDeclarationDate: '',
        notes: '',
      }));
      setActiveTab('tracker');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not save examination record.');
    } finally {
      setSavingManual(false);
    }
  };

  const handleSaveResultDate = async (exam: ExamScheduleRecord) => {
    const draft =
      resultDateDrafts[exam.id] !== undefined
        ? resultDateDrafts[exam.id]
        : exam.resultDeclarationDate;
    if (draft && computeDaysBetween(exam.lastExamDate, draft)! < 0) {
      showToast('Result Declaration Date cannot be earlier than Last Exam Date.');
      return;
    }
    setSavingExamId(exam.id);
    try {
      await updateExamSchedule(exam.id, { resultDeclarationDate: draft });
      setResultDateDrafts((prev) => {
        const next = { ...prev };
        delete next[exam.id];
        return next;
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to update result date.');
    } finally {
      setSavingExamId(null);
    }
  };

  const handleSyncFromResults = async () => {
    setSyncingResults(true);
    try {
      await syncExamsFromStoredResults();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not sync with stored results.');
    } finally {
      setSyncingResults(false);
    }
  };

  // Restore or clear timetable attachment preview whenever URL docId changes (Back/Forward/Reload)
  useEffect(() => {
    if (!docPreviewId) {
      setPreviewDoc((prev) => {
        if (prev?.url) URL.revokeObjectURL(prev.url);
        return null;
      });
      return;
    }
    if (previewDoc?.examId === docPreviewId) return;

    let cancelled = false;
    void fetchExamTimetableFile(docPreviewId)
      .then(({ blob, mimeType, fileName }) => {
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        setPreviewDoc((prev) => {
          if (prev?.url) URL.revokeObjectURL(prev.url);
          return { examId: docPreviewId, url, mimeType, fileName };
        });
      })
      .catch((err) => {
        if (!cancelled) {
          showToast(err instanceof Error ? err.message : 'Unable to open timetable file.');
          commitTimetableQuery({ docId: undefined });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [commitTimetableQuery, docPreviewId, fetchExamTimetableFile, previewDoc?.examId, showToast]);

  const handleViewTimetableFile = (examId: string) => {
    commitTimetableQuery({ docId: examId }, { push: true, highlightId: examId });
  };

  const closePreviewDoc = useCallback(() => {
    if (previewDoc?.url) URL.revokeObjectURL(previewDoc.url);
    setPreviewDoc(null);
    if (docPreviewId) {
      goBack('exams/timetables');
    }
  }, [docPreviewId, goBack, previewDoc?.url]);

  // Esc key closes pushed acknowledgement or timetable preview modal cleanly
  useEffect(() => {
    if (!ackModalId && !revalAckModalId && !docPreviewId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')) return;
      if (ackModalId) {
        e.preventDefault();
        goBack('exams/acknowledgements');
      } else if (revalAckModalId) {
        e.preventDefault();
        goBack('exams/revaluation');
      } else if (docPreviewId) {
        e.preventDefault();
        closePreviewDoc();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [ackModalId, closePreviewDoc, docPreviewId, goBack, revalAckModalId]);

  const manualCourseBatches = existingBatchesByCourse[manualForm.course] || [];
  const manualMaxSem = totalSemestersForCourse(manualForm.course);

  const feeSummaryMetrics = useMemo(() => {
    const totalCollected = examFees.reduce((acc, f) => acc + Number(f.amount || 0), 0);
    const unmatchedReceipts = examFees.filter((f) => !f.matched).length;
    const paidStudentsCount = new Set(
      examFees.map((f) => f.matchedStudentId || f.rollNo.trim().toUpperCase()),
    ).size;
    return {
      totalCollected,
      unmatchedReceipts,
      paidStudentsCount,
    };
  }, [examFees]);

  const formattedLastSynced = useMemo(() => {
    if (!examFeesLastSynced) return 'Not synced yet';
    const d = new Date(examFeesLastSynced);
    if (Number.isNaN(d.getTime())) return examFeesLastSynced;
    return d.toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }, [examFeesLastSynced]);

  const sectionTabs: Array<{
    id: ExamHubSection;
    label: string;
    icon: string;
    badge?: number;
  }> = [
    { id: 'notifications', label: 'Notifications', icon: 'campaign', badge: examNotifications.length },
    { id: 'candidates', label: 'Candidates', icon: 'groups' },
    { id: 'fee-ledger', label: 'Fee Ledger', icon: 'receipt_long', badge: examFees.length },
    { id: 'acknowledgements', label: 'Acknowledgements', icon: 'verified' },
    { id: 'revaluation', label: 'Revaluation', icon: 'fact_check' },
    { id: 'reports', label: 'Reports', icon: 'summarize' },
    { id: 'timetables', label: 'Timetables', icon: 'calendar_month', badge: examSchedules.length },
  ];

  return (
    <div className="space-y-5">
      {/* Hidden input used by per-row "Revise" button */}
      <input
        ref={reviseInputRef}
        type="file"
        accept=".pdf,.png,.jpg,.jpeg,.webp,.xlsx,.xls,.csv,.txt"
        onChange={handleReviseFileChange}
        className="hidden"
      />

      {/* Unified Examinations Hub Header */}
      <header className="flex flex-col gap-3 pb-3 border-b border-light-outline-variant">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div>
            <h1 className="font-headline text-headline-lg text-light-primary text-balance">
              Examinations
            </h1>
            <p className="font-body text-body-md text-light-on-surface-variant text-pretty mt-0.5">
              Notifications, Regular &amp; Arrear candidate lists, fee counter receipts, acknowledgements, and timetables.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-label text-label-md text-light-primary tabular-nums">
              <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                sync
              </span>
              <span>Last synced: {formattedLastSynced}</span>
            </span>
          </div>
        </div>

        {/* Live Summary Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="p-3 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant">
            <div className="font-label text-label-sm text-light-on-surface-variant uppercase">
              Notifications
            </div>
            <div className="font-title text-title-lg text-light-primary tabular-nums mt-0.5">
              {examNotifications.length}
            </div>
            <div className="font-body text-body-sm text-light-on-surface-variant">
              {examNotifications.filter((n) => n.status === 'open').length} open ·{' '}
              {examNotifications.filter((n) => n.status === 'draft').length} draft
            </div>
          </div>

          <div className="p-3 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant">
            <div className="font-label text-label-sm text-light-on-surface-variant uppercase">
              Fee Receipts Synced
            </div>
            <div className="font-title text-title-lg text-light-primary tabular-nums mt-0.5">
              {examFees.length}
            </div>
            <div className="font-body text-body-sm text-light-on-surface-variant tabular-nums">
              {feeSummaryMetrics.paidStudentsCount} students paid
            </div>
          </div>

          <div className="p-3 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant">
            <div className="font-label text-label-sm text-light-on-surface-variant uppercase">
              Amount Collected
            </div>
            <div className="font-title text-title-lg text-light-primary tabular-nums mt-0.5">
              ₹{feeSummaryMetrics.totalCollected.toLocaleString('en-IN')}
            </div>
            <div className="font-body text-body-sm text-light-on-surface-variant tabular-nums">
              {feeSummaryMetrics.unmatchedReceipts} unmatched receipt(s)
            </div>
          </div>

          <div className="p-3 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant">
            <div className="font-label text-label-sm text-light-on-surface-variant uppercase">
              Timetable Schedules
            </div>
            <div className="font-title text-title-lg text-light-primary tabular-nums mt-0.5">
              {examSchedules.length}
            </div>
            <div className="font-body text-body-sm text-light-on-surface-variant">
              {kpis.declaredCount} results declared · {kpis.awaitingCount} awaiting
            </div>
          </div>
        </div>

        {/* Sub-view Switcher */}
        <nav aria-label="Examinations sub-views" className="flex flex-wrap items-center gap-1.5">
          {sectionTabs.map((tab) => {
            const active = hubSection === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() =>
                  navigate('exams', {
                    examSection: tab.id,
                    query:
                      tab.id === 'candidates' && Object.keys(lastCandidatesQueryRef.current).length > 0
                        ? lastCandidatesQueryRef.current
                        : undefined,
                  })
                }
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-sm font-label text-label-md border cursor-pointer transition-colors ${
                  active
                    ? 'bg-light-primary text-light-on-primary border-light-primary'
                    : 'bg-light-surface-container-lowest text-light-on-surface border-light-outline-variant hover:bg-light-surface-container-low'
                }`}
              >
                <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
                  {tab.icon}
                </span>
                <span>{tab.label}</span>
                {typeof tab.badge === 'number' && tab.badge > 0 && (
                  <span
                    className={`px-1.5 py-0.5 rounded-xs text-label-sm tabular-nums ${
                      active
                        ? 'bg-light-tertiary-container text-light-on-tertiary-container'
                        : 'bg-light-surface-container-low text-light-primary'
                    }`}
                  >
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </header>

      {cleanupReport?.hasImpact && !cleanupReport.bannerDismissedAt && (
        <div
          role="region"
          aria-label="Payment cleanup summary banner"
          className="px-4 py-3 rounded-sm bg-light-surface-container-low border-l-4 border-light-primary border border-light-outline-variant flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <span className="material-symbols-outlined text-[20px] text-light-primary shrink-0 mt-0.5" aria-hidden="true">
              verified_user
            </span>
            <div className="font-body text-body-sm text-light-on-surface">
              <strong className="font-label text-light-primary">
                Payment cleanup ran on{' '}
                {(() => {
                  const dt = new Date(cleanupReport.ranAt);
                  return Number.isNaN(dt.getTime())
                    ? cleanupReport.ranAt
                    : dt.toLocaleString('en-IN', {
                        day: '2-digit',
                        month: 'short',
                        year: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      });
                })()}
                :
              </strong>{' '}
              <span className="tabular-nums">
                {cleanupReport.receiptsHistoricalCount} receipt(s) became Historical,{' '}
                {cleanupReport.studentsChangedCount} student(s) changed status.
              </span>
              {cleanupReport.issuedAckConflicts.length > 0 && (
                <span className="ml-1.5 font-label text-red-800">
                  ({cleanupReport.issuedAckConflicts.length} Issued Ack conflict(s) flagged)
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() =>
                navigate('exams', {
                  examSection: 'candidates',
                  query: {
                    ...(selectedNotificationId ? { notif: selectedNotificationId } : {}),
                    cleanupReport: '1',
                  },
                })
              }
              className="px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer"
            >
              View report
            </button>
            <button
              type="button"
              disabled={dismissingCleanup}
              onClick={() => void handleDismissCleanupBanner()}
              className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white text-light-on-surface-variant hover:text-light-on-surface font-label text-label-sm cursor-pointer disabled:opacity-60"
            >
              {dismissingCleanup ? 'Dismissing...' : 'Dismiss'}
            </button>
          </div>
        </div>
      )}

      {hubSection === 'notifications' && (
        <ExamNotificationsPanel
          selectedNotificationId={selectedNotificationId}
          onSelectNotification={handleSelectNotification}
          onOpenCandidates={(notifId) => {
            navigate('exams', {
              examSection: 'candidates',
              query: { notif: notifId },
            });
          }}
        />
      )}

      {candidatesMounted && (
        <div className={hubSection === 'candidates' ? '' : 'hidden'}>
          <ExamCandidatesPanel
            isActive={hubSection === 'candidates'}
            selectedNotificationId={selectedNotificationId}
            onSelectNotification={handleSelectNotification}
            onNavigateToNotifications={() =>
              navigate('exams', { examSection: 'notifications' })
            }
          />
        </div>
      )}

      {hubSection === 'fee-ledger' && <ExamFeesView embedded />}

      {hubSection === 'acknowledgements' && (
        <div className="flex flex-col gap-4">
          <div className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <label className="font-label text-label-md text-light-on-surface-variant">
                  Notification:
                </label>
                <select
                  value={selectedNotificationId}
                  onChange={(e) => handleSelectNotification(e.target.value)}
                  className="min-w-[260px] px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                >
                  {examNotifications.length === 0 ? (
                    <option value="">No notifications</option>
                  ) : (
                    examNotifications.map((n) => (
                      <option key={n.id} value={n.id}>
                        [{n.status.toUpperCase()}] {stripBbaFromText(n.title)}
                      </option>
                    ))
                  )}
                </select>
                <button
                  type="button"
                  disabled={loadingAcks || !selectedNotificationId}
                  onClick={() => void loadAcknowledgementsForSelected()}
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-low font-label text-label-sm text-light-primary cursor-pointer disabled:opacity-50"
                >
                  {loadingAcks ? 'Refreshing...' : 'Refresh'}
                </button>
                {canManage && selectedNotificationId && (
                  <button
                    type="button"
                    disabled={loadingAcks}
                    onClick={async () => {
                      setLoadingAcks(true);
                      try {
                        const resp = await reconcileNotificationPayments(selectedNotificationId);
                        setAckPayload(resp);
                      } finally {
                        setLoadingAcks(false);
                      }
                    }}
                    className="px-3 py-1.5 rounded-sm bg-light-tertiary-container text-light-on-tertiary-container font-label text-label-sm cursor-pointer disabled:opacity-50"
                  >
                    Reconcile Fee Receipts
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={ackStatusFilter}
                  onChange={(e) =>
                    commitAckQuery({
                      status:
                        e.target.value !== 'ALL' ? e.target.value : undefined,
                    })
                  }
                  className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                >
                  <option value="ALL">All Acknowledgements</option>
                  <option value="Issued">Issued Only</option>
                  <option value="Partial">Partial Acknowledgements</option>
                  <option value="Voided">Voided Only</option>
                </select>
                <input
                  type="search"
                  value={ackSearchInput}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setAckSearchInput(nextVal);
                    commitAckQuery({ q: nextVal.trim() || undefined });
                  }}
                  placeholder="Search roll no, name, receipt no, tx ref, ack no..."
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm w-72"
                />
                <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-label text-label-sm cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={showHiddenAcks}
                    onChange={(e) =>
                      commitAckQuery({
                        hidden: e.target.checked ? '1' : undefined,
                      })
                    }
                  />
                  <span>
                    Show hidden / voided ({ackPayload?.summary.hiddenAcknowledgementCount ?? 0})
                  </span>
                </label>
                {(ackStatusFilter !== 'ALL' || Boolean(ackSearch) || showHiddenAcks) && (
                  <button
                    type="button"
                    onClick={() => {
                      setAckSearchInput('');
                      resetRouteFilters(
                        'exams/acknowledgements',
                        selectedNotificationId
                          ? { notif: selectedNotificationId }
                          : undefined,
                      );
                    }}
                    className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-low text-light-primary hover:bg-light-surface-container font-label text-label-sm cursor-pointer"
                  >
                    Reset filters
                  </button>
                )}
              </div>
            </div>

            {ackPayload && (
              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-light-outline-variant font-label text-label-sm tabular-nums">
                <span className="px-2.5 py-1 rounded-xs bg-emerald-50 text-emerald-900 border border-emerald-300">
                  Issued:{' '}
                  {(ackPayload.acknowledgements || []).filter((a) => a.status === 'Issued').length}
                </span>
                <span className="px-2.5 py-1 rounded-xs bg-amber-50 text-amber-900 border border-amber-300">
                  Partial:{' '}
                  {
                    (ackPayload.acknowledgements || []).filter(
                      (a) => a.status === 'Issued' && a.isPartial,
                    ).length
                  }
                </span>
                <span className="px-2.5 py-1 rounded-xs bg-red-50 text-red-900 border border-red-300">
                  Voided:{' '}
                  {(ackPayload.acknowledgements || []).filter((a) => a.status === 'Voided').length}
                </span>
                {(ackPayload.summary.hiddenAcknowledgementCount ?? 0) > 0 && (
                  <span className="px-2.5 py-1 rounded-xs bg-slate-100 text-slate-800 border border-slate-300">
                    Hidden: {ackPayload.summary.hiddenAcknowledgementCount}
                  </span>
                )}
                {readyToIssueCandidates.length > 0 && (
                  <span className="px-2.5 py-1 rounded-xs bg-light-primary text-light-on-primary">
                    Ready to Issue (Paid): {readyToIssueCandidates.length}
                  </span>
                )}
                {autoIssueBlockedCount > 0 && (
                  <span
                    title="Paid or pending students held back from automatic acknowledgement issuing (e.g. Needs Confirmation, Surplus Suggestion, Voided Ack, Discontinued, Missing Optional)."
                    className="px-2.5 py-1 rounded-xs bg-amber-50 text-amber-950 border border-amber-400"
                  >
                    Auto-Issue Held: {autoIssueBlockedCount}
                  </span>
                )}
              </div>
            )}
          </div>

          {readyToIssueCandidates.length > 0 && canManage && (
            <div className="p-3.5 rounded-sm bg-emerald-50 border border-emerald-300 flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-label text-label-md text-emerald-950">
                  Students Fully Paid &amp; Ready for Acknowledgement ({readyToIssueCandidates.length})
                </div>
                <button
                  type="button"
                  disabled={loadingReadyAckPreview || issuingAllReady || !selectedNotificationId}
                  onClick={async () => {
                    if (!selectedNotificationId) return;
                    setLoadingReadyAckPreview(true);
                    try {
                      const prev = await previewReadyAcknowledgements(selectedNotificationId);
                      setIssueAllReadyReason('');
                      setReadyAckPreview(prev);
                    } catch {
                      // toast handled in context
                    } finally {
                      setLoadingReadyAckPreview(false);
                    }
                  }}
                  className="px-3 py-1 rounded-xs bg-emerald-800 hover:bg-emerald-900 text-white font-label text-label-sm cursor-pointer disabled:opacity-50"
                >
                  {loadingReadyAckPreview
                    ? 'Preparing Preview...'
                    : `Issue all ready acknowledgements (${readyToIssueCandidates.length})`}
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {readyToIssueCandidates.slice(0, 10).map((cand) => (
                  <button
                    key={cand.studentId}
                    type="button"
                    onClick={async () => {
                      const resp = await issueExamAcknowledgement(selectedNotificationId, {
                        studentId: cand.studentId,
                      });
                      setAckPayload(resp);
                      if (resp.acknowledgement) {
                        commitAckQuery(
                          { ackId: resp.acknowledgement.id },
                          { push: true, highlightId: resp.acknowledgement.id },
                        );
                      }
                    }}
                    className="px-2.5 py-1 rounded-xs bg-emerald-700 text-white font-label text-label-sm cursor-pointer"
                  >
                    Issue Ack: {cand.regNo || cand.admissionNo || 'Pending Reg'} · {cand.fullName} (₹
                    {cand.feePaid.toLocaleString('en-IN')})
                  </button>
                ))}
                {readyToIssueCandidates.length > 10 && (
                  <button
                    type="button"
                    onClick={() =>
                      navigate('exams', {
                        examSection: 'candidates',
                        query: selectedNotificationId
                          ? { notif: selectedNotificationId }
                          : undefined,
                      })
                    }
                    className="px-2.5 py-1 rounded-xs border border-emerald-700 text-emerald-900 font-label text-label-sm cursor-pointer"
                  >
                    View all in Candidates tab →
                  </button>
                )}
              </div>
            </div>
          )}

          {readyAckPreview && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Issue Ready Acknowledgements Confirmation"
              className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
            >
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!selectedNotificationId || readyAckPreview.readyCount === 0) return;
                  setIssuingAllReady(true);
                  try {
                    const resp = await issueReadyAcknowledgements(selectedNotificationId, {
                      confirm: true,
                      reason: issueAllReadyReason.trim() || undefined,
                    });
                    setAckPayload(resp);
                    setReadyAckPreview(null);
                    setIssueAllReadyReason('');
                  } catch {
                    // toast handled in context
                  } finally {
                    setIssuingAllReady(false);
                  }
                }}
                className="w-full max-w-3xl max-h-[85vh] overflow-y-auto rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-4"
              >
                <div className="flex items-start justify-between border-b border-light-outline-variant pb-3">
                  <div>
                    <h3 className="font-title text-title-md text-light-primary">
                      Issue All Ready Acknowledgements ({readyAckPreview.readyCount})
                    </h3>
                    <p className="font-body text-body-sm text-light-on-surface-variant">
                      {readyAckPreview.notificationTitle}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setReadyAckPreview(null)}
                    className="text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
                  >
                    <span className="material-symbols-outlined">close</span>
                  </button>
                </div>

                {readyAckPreview.items.length === 0 ? (
                  <div className="p-4 rounded-xs bg-light-surface-container-low font-body text-body-sm text-light-on-surface-variant">
                    No eligible students remaining in the Ready to Issue backlog.
                  </div>
                ) : (
                  <div className="max-h-64 overflow-y-auto border border-light-outline-variant rounded-xs">
                    <table className="w-full text-left border-collapse font-body text-body-sm">
                      <thead className="bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant sticky top-0">
                        <tr>
                          <th className="px-2.5 py-1.5">Reg No</th>
                          <th className="px-2.5 py-1.5">Student</th>
                          <th className="px-2.5 py-1.5">Course / Batch</th>
                          <th className="px-2.5 py-1.5 text-right">Paid</th>
                          <th className="px-2.5 py-1.5">Backlog Reason</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-light-outline-variant">
                        {readyAckPreview.items.map((item) => (
                          <tr key={item.studentId}>
                            <td className="px-2.5 py-1.5 font-mono">{item.regNo || 'Pending'}</td>
                            <td className="px-2.5 py-1.5">{item.fullName}</td>
                            <td className="px-2.5 py-1.5">
                              {item.course} · {item.batch}
                            </td>
                            <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">
                              ₹{item.feePaid.toLocaleString('en-IN')}
                            </td>
                            <td className="px-2.5 py-1.5 text-light-on-surface-variant">
                              {item.reason}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {readyAckPreview.readyCount > 0 && (
                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-sm text-light-on-surface-variant">
                      Note / Reason (optional)
                    </span>
                    <input
                      type="text"
                      value={issueAllReadyReason}
                      onChange={(e) => setIssueAllReadyReason(e.target.value)}
                      placeholder="e.g. Issuing backlog acknowledgements for students paid before auto-issue cutoff"
                      className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                    />
                  </label>
                )}

                <div className="flex justify-end gap-2 pt-2 border-t border-light-outline-variant">
                  <button
                    type="button"
                    onClick={() => setReadyAckPreview(null)}
                    className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={issuingAllReady || readyAckPreview.readyCount === 0}
                    className="px-4 py-1.5 rounded-sm bg-emerald-700 text-white font-label text-label-md cursor-pointer disabled:opacity-50"
                  >
                    {issuingAllReady
                      ? 'Issuing Acknowledgements...'
                      : `Confirm & Issue (${readyAckPreview.readyCount})`}
                  </button>
                </div>
              </form>
            </div>
          )}

          {filteredAcknowledgements.length === 0 ? (
            <div className="p-8 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-center font-body text-body-md text-light-on-surface-variant">
              {loadingAcks
                ? 'Loading acknowledgement records...'
                : 'No acknowledgement receipts found for the selected notification and filter.'}
            </div>
          ) : (
            <div className="rounded-sm bg-light-surface-container-lowest border border-light-outline-variant overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead className="bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant uppercase">
                  <tr>
                    <th className="px-3 py-2">Ack No</th>
                    <th className="px-3 py-2">Issued</th>
                    <th className="px-3 py-2">Student</th>
                    <th className="px-3 py-2">Components &amp; Optionals</th>
                    <th className="px-3 py-2 text-right">Amount Paid</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                  {filteredAcknowledgements.map((ack) => {
                    const stu = studentLookupById.get(ack.studentId);
                    const peerStudentIds = filteredAcknowledgements.map((a) => a.studentId);
                    const isUnprintedNew = ack.status === 'Issued' && !printedAckIds.has(ack.id);
                    return (
                      <tr
                        key={ack.id}
                        data-nav-row-id={ack.id}
                        className={
                          isUnprintedNew
                            ? 'bg-[#fdf8e6] hover:bg-[#faf0d2]'
                            : 'hover:bg-light-surface-container-low/40'
                        }
                      >
                        <td className="px-3 py-2.5 font-mono text-label-sm text-light-primary whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <span>{ack.acknowledgementNo}</span>
                            {isUnprintedNew && (
                              <span className="font-label text-[11px] font-semibold text-[#8A5A00]">
                                New · Not printed
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-light-on-surface-variant">
                            {ack.receiptNos.length > 0 ? ack.receiptNos.join(', ') : '—'}
                          </div>
                          {ack.replacesAckNo && (
                            <div className="text-[11px] text-[#002147]">
                              Replaces {ack.replacesAckNo}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-label-sm text-light-on-surface whitespace-nowrap tabular-nums">
                          {formatAckDateTime(ack.issuedAt)}
                        </td>
                        <td className="px-3 py-2.5">
                          <button
                            type="button"
                            onClick={() =>
                              navigate('student-details', {
                                studentId: ack.studentId,
                                rowId: ack.id,
                                peerStudentIds,
                              })
                            }
                            className="font-label text-label-md text-light-primary hover:underline text-left cursor-pointer"
                          >
                            {stu?.fullName || ack.rollNo}
                          </button>
                          <div className="font-mono text-label-sm text-light-on-surface-variant">
                            {ack.rollNo}
                            {stu?.batch ? ` · ${stu.batch}` : ''}
                          </div>
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="flex flex-wrap gap-1">
                            {ack.regularSummary.map((r) => (
                              <span
                                key={`r-${r.semester}`}
                                className="px-1.5 py-0.5 rounded-xs bg-light-primary text-light-on-primary font-label text-[11px]"
                              >
                                Reg S{r.semester} ({r.papers.length}p)
                              </span>
                            ))}
                            {ack.supplementarySummary.map((s) => (
                              <span
                                key={`s-${s.semester}`}
                                className="px-1.5 py-0.5 rounded-xs bg-light-tertiary-container text-light-on-tertiary-container font-label text-[11px]"
                              >
                                Supp S{s.semester} ({s.papers.length}p)
                              </span>
                            ))}
                            {ack.optionalSummary.map((o) => (
                              <span
                                key={`o-${o.semester}-${o.paperCode}`}
                                className="px-1.5 py-0.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-label text-[11px]"
                              >
                                Opt: {o.paperCode}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums font-label">
                          ₹{ack.totalFeePaid.toLocaleString('en-IN')}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <div className="flex flex-wrap items-center gap-1">
                            <span
                              className={`px-2 py-0.5 rounded-xs border font-label text-label-sm ${
                                ack.status === 'Voided'
                                  ? 'bg-red-50 text-red-800 border-red-300'
                                  : ack.isPartial
                                    ? 'bg-amber-50 text-amber-900 border-amber-300'
                                    : 'bg-emerald-50 text-emerald-800 border-emerald-300'
                              }`}
                            >
                              {ack.status}
                              {ack.isPartial ? ' (Partial)' : ''}
                            </span>
                            {ack.needsRegNoReissue && ack.status === 'Issued' && (
                              <span
                                className="px-1.5 py-0.5 rounded-xs bg-amber-100 text-amber-950 border border-amber-400 font-label text-[11px]"
                                title={
                                  ack.currentStudentRegNo
                                    ? `Mapped Register No: ${ack.currentStudentRegNo}`
                                    : undefined
                                }
                              >
                                Reg No Reissue Recommended
                              </span>
                            )}
                            {ack.hiddenAt && (
                              <span className="px-1.5 py-0.5 rounded-xs bg-slate-100 text-slate-700 border border-slate-300 font-label text-[11px]">
                                Hidden
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <a
                              href={`/verify?ack=${encodeURIComponent(ack.acknowledgementNo)}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="px-2 py-1 rounded-xs border border-[#002147] text-[#002147] hover:bg-[#fdf8e6] font-label text-label-sm"
                            >
                              Verify
                            </a>
                            <button
                              type="button"
                              onClick={() =>
                                commitAckQuery(
                                  { ackId: ack.id },
                                  { push: true, highlightId: ack.id },
                                )
                              }
                              className="px-2.5 py-1 rounded-xs bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer"
                            >
                              View / Print
                            </button>
                            {canEdit && ack.needsRegNoReissue && ack.status === 'Issued' && (
                              <button
                                type="button"
                                onClick={() =>
                                  setReissueRegNoModal({
                                    ack,
                                    reason: `Register number issued (${ack.currentStudentRegNo || 'mapped'})`,
                                  })
                                }
                                className="px-2 py-1 rounded-xs border border-amber-500 bg-amber-50 text-amber-950 hover:bg-amber-100 font-label text-label-sm cursor-pointer"
                              >
                                Reissue Ack (With Reg No)
                              </button>
                            )}
                            {canEdit &&
                              !ack.hiddenAt &&
                              (ack.status === 'Voided' || ack.isPartial) && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setHideDraftTarget(ack);
                                    setHideDraftReason('');
                                    setHideDraftError('');
                                  }}
                                  className="px-2 py-1 rounded-xs border border-red-300 bg-red-50 text-red-900 hover:bg-red-100 font-label text-label-sm cursor-pointer"
                                >
                                  Delete Draft / Partial
                                </button>
                              )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <ExamAcknowledgementModal
            acknowledgement={selectedAckModal}
            notification={
              examNotifications.find((n) => n.id === selectedNotificationId) || null
            }
            studentMeta={
              selectedAckModal ? studentLookupById.get(selectedAckModal.studentId) || null : null
            }
            canVoid={canEdit}
            onClose={() => goBack('exams/acknowledgements')}
            onVoid={async (ackId, opts) => {
              if (!selectedNotificationId) return;
              const resp = await voidExamAcknowledgement(selectedNotificationId, ackId, opts);
              setAckPayload(resp);
              const nextAck = resp.reissued || resp.voided;
              if (nextAck) {
                commitAckQuery({ ackId: nextAck.id });
              }
            }}
            onReissueWithRegNo={async (ackId, reason) => {
              if (!selectedNotificationId) return;
              const resp = await reissueAckWithRegNo(selectedNotificationId, ackId, reason);
              setAckPayload(resp);
              if (resp.reissued) {
                commitAckQuery({ ackId: resp.reissued.id });
              }
            }}
          />

          {reissueRegNoModal && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Reissue acknowledgement with register number"
              className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
              onClick={(e) => {
                if (e.target === e.currentTarget && !reissuingWithRegNo) {
                  setReissueRegNoModal(null);
                }
              }}
            >
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const clean = reissueRegNoModal.reason.trim();
                  if (!clean || !selectedNotificationId) return;
                  setReissuingWithRegNo(true);
                  try {
                    const resp = await reissueAckWithRegNo(
                      selectedNotificationId,
                      reissueRegNoModal.ack.id,
                      clean,
                    );
                    setAckPayload(resp);
                    setReissueRegNoModal(null);
                    if (resp.reissued) {
                      commitAckQuery({ ackId: resp.reissued.id });
                    }
                  } finally {
                    setReissuingWithRegNo(false);
                  }
                }}
                className="w-full max-w-md rounded-sm bg-white border-2 border-[#002147] p-5 flex flex-col gap-3"
              >
                <div className="font-title text-title-md text-[#002147]">
                  Reissue Acknowledgement With Register No
                </div>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  This will void{' '}
                  <strong className="font-mono text-[#002147]">
                    {reissueRegNoModal.ack.acknowledgementNo}
                  </strong>{' '}
                  (issued while Register No was pending) and create a replacement acknowledgement
                  bearing{' '}
                  <strong className="font-mono text-[#002147]">
                    {reissueRegNoModal.ack.currentStudentRegNo || 'the mapped Register No'}
                  </strong>
                  .
                </p>
                <label className="flex flex-col gap-1">
                  <span className="font-label text-label-sm text-light-on-surface">
                    Mandatory Reissue Reason *
                  </span>
                  <input
                    type="text"
                    required
                    value={reissueRegNoModal.reason}
                    onChange={(e) =>
                      setReissueRegNoModal((prev) =>
                        prev ? { ...prev, reason: e.target.value } : null,
                      )
                    }
                    placeholder="e.g. Register number allotted by AKNU"
                    className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                  />
                </label>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    disabled={reissuingWithRegNo}
                    onClick={() => setReissueRegNoModal(null)}
                    className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-sm cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={reissuingWithRegNo || !reissueRegNoModal.reason.trim()}
                    className="px-3.5 py-1.5 rounded-sm bg-[#002147] text-white font-label text-label-sm cursor-pointer disabled:opacity-50"
                  >
                    {reissuingWithRegNo ? 'Reissuing…' : 'Confirm Reissue'}
                  </button>
                </div>
              </form>
            </div>
          )}

          {hideDraftTarget && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Hide draft or voided acknowledgement"
              className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
              onClick={(e) => {
                if (e.target === e.currentTarget && !hidingDraft) setHideDraftTarget(null);
              }}
            >
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const clean = hideDraftReason.trim();
                  if (!clean) {
                    setHideDraftError('Enter a mandatory reason before hiding this acknowledgement.');
                    return;
                  }
                  if (!selectedNotificationId) return;
                  setHideDraftError('');
                  setHidingDraft(true);
                  try {
                    const resp = await hideDraftAcknowledgement(
                      selectedNotificationId,
                      hideDraftTarget.id,
                      { reason: clean, includeHidden: showHiddenAcks },
                    );
                    setAckPayload(resp);
                    setHideDraftTarget(null);
                    setHideDraftReason('');
                  } finally {
                    setHidingDraft(false);
                  }
                }}
                className="w-full max-w-md rounded-sm bg-white border-2 border-[#002147] p-5 flex flex-col gap-3"
              >
                <div className="font-title text-title-md text-[#002147]">
                  Hide {hideDraftTarget.isPartial ? 'Partial / Draft' : 'Voided'} Acknowledgement
                </div>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Acknowledgement{' '}
                  <strong className="font-mono text-[#002147]">
                    {hideDraftTarget.acknowledgementNo}
                  </strong>{' '}
                  will be marked Voided &amp; hidden from the default list. Its number and verification
                  audit trail remain preserved.
                </p>
                <label className="flex flex-col gap-1">
                  <span className="font-label text-label-sm text-light-on-surface">
                    Mandatory Reason *
                  </span>
                  <input
                    type="text"
                    value={hideDraftReason}
                    onChange={(e) => {
                      setHideDraftReason(e.target.value);
                      setHideDraftError('');
                    }}
                    placeholder="e.g. Draft created before receipt adjustment"
                    className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                  />
                </label>
                {hideDraftError && (
                  <div className="font-body text-body-sm text-red-700">{hideDraftError}</div>
                )}
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    disabled={hidingDraft}
                    onClick={() => setHideDraftTarget(null)}
                    className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-sm cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={hidingDraft}
                    className="px-3.5 py-1.5 rounded-sm bg-red-700 text-white font-label text-label-sm cursor-pointer disabled:opacity-60"
                  >
                    {hidingDraft ? 'Hiding...' : 'Confirm Hide'}
                  </button>
                </div>
              </form>
            </div>
          )}
        </div>
      )}

      {hubSection === 'revaluation' && (
        <div className="flex flex-col gap-4">
          {/* Exam Notification Selector + Results Release Status */}
          <div className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <label className="font-label text-label-md text-light-on-surface-variant">
                  Examination:
                </label>
                <select
                  value={activeRevalNotificationId}
                  onChange={(e) => {
                    setRevalSelectedStudentId('');
                    setRevalSelectedPapers([]);
                    setRevalNotes('');
                    handleSelectNotification(e.target.value);
                  }}
                  className="min-w-[280px] px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                >
                  {revalExams.length === 0 ? (
                    <option value="">No examination notifications</option>
                  ) : (
                    revalExams.map((item) => {
                      const statusTag = !item.resultsReleased
                        ? 'Awaiting Results'
                        : item.acceptingApplications === false
                          ? 'Results Released · 15-Day Window Closed'
                          : 'Results Released · Revaluation Open';
                      return (
                        <option key={item.notification.id} value={item.notification.id}>
                          [{statusTag}] {stripBbaFromText(item.notification.title)}
                        </option>
                      );
                    })
                  )}
                </select>
                <button
                  type="button"
                  disabled={loadingRevalExams || loadingRevalDash}
                  onClick={() => void loadRevaluationData()}
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-low font-label text-label-sm text-light-primary cursor-pointer disabled:opacity-50"
                >
                  {loadingRevalDash ? 'Refreshing...' : 'Refresh'}
                </button>
                {canManage && (
                  <button
                    type="button"
                    disabled={detectingRevalFromResults || loadingRevalExams}
                    onClick={async () => {
                      setDetectingRevalFromResults(true);
                      try {
                        const res = await detectRevaluationFromAknuResults();
                        await loadRevaluationData();
                        if (res.notificationIds.length > 0) {
                          handleSelectNotification(res.notificationIds[0]);
                        }
                      } finally {
                        setDetectingRevalFromResults(false);
                      }
                    }}
                    className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-label text-label-sm text-light-primary cursor-pointer disabled:opacity-50"
                    title="Auto-open 15-day Revaluation from recent AKNU result uploads even if no prior Exam Notification or Timetable was added"
                  >
                    {detectingRevalFromResults ? 'Detecting...' : 'Detect from AKNU Results'}
                  </button>
                )}
                {canManage && activeRevalNotificationId && revalDashboard?.resultsReleased && (
                  <button
                    type="button"
                    disabled={reconcilingReval}
                    onClick={async () => {
                      if (!activeRevalNotificationId) return;
                      setReconcilingReval(true);
                      try {
                        await reconcileRevaluationPayments(activeRevalNotificationId);
                        await loadRevaluationData({ silent: true });
                      } finally {
                        setReconcilingReval(false);
                      }
                    }}
                    className="px-3 py-1.5 rounded-sm bg-light-tertiary-container text-light-on-tertiary-container font-label text-label-sm cursor-pointer disabled:opacity-50"
                  >
                    {reconcilingReval ? 'Matching...' : 'Sync Revaluation Receipts'}
                  </button>
                )}
              </div>

              {revalDashboard && (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={filteredRevalApplications.length === 0}
                    onClick={() =>
                      exportRevaluationCsv(
                        filteredRevalApplications,
                        `rgil-revaluation-${revalDashboard.notification.reference || 'list'}.csv`,
                      )
                    }
                    className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-label text-label-sm text-light-primary cursor-pointer disabled:opacity-40"
                  >
                    Export CSV
                  </button>
                  <button
                    type="button"
                    disabled={filteredRevalApplications.length === 0}
                    onClick={() =>
                      exportRevaluationExcel(
                        filteredRevalApplications,
                        `rgil-revaluation-${revalDashboard.notification.reference || 'list'}.xlsx`,
                      )
                    }
                    className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-label text-label-sm text-light-primary cursor-pointer disabled:opacity-40"
                  >
                    Export Excel
                  </button>
                </div>
              )}
            </div>

            {revalDashboard && (
              <div
                className={`px-3.5 py-2.5 rounded-sm border flex flex-col gap-2 ${
                  !revalDashboard.resultsReleased
                    ? 'bg-amber-50 border-amber-300 text-amber-950'
                    : revalDashboard.acceptingApplications === false
                      ? 'bg-neutral-100 border-neutral-300 text-neutral-900'
                      : 'bg-emerald-50 border-emerald-300 text-emerald-950'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-body text-body-sm">
                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                      {!revalDashboard.resultsReleased
                        ? 'schedule'
                        : revalDashboard.acceptingApplications === false
                          ? 'event_busy'
                          : 'check_circle'}
                    </span>
                    <span>
                      <strong>
                        {!revalDashboard.resultsReleased
                          ? 'Revaluation Locked (Results Not Released):'
                          : revalDashboard.acceptingApplications === false
                            ? 'Revaluation Closed (15-Day Window Expired):'
                            : 'Revaluation Open (15-Day Window from Release Date):'}
                      </strong>{' '}
                      {revalDashboard.releaseReason}
                    </span>
                  </div>
                  <span className="font-label text-label-sm tabular-nums">
                    Flat Fee: ₹1,000 per selected subject · Window: 15 Days from Release
                  </span>
                </div>

                {(revalDashboard.semesterWindows || []).length > 0 && (
                  <div className="overflow-x-auto bg-white/85 rounded-xs border border-black/10">
                    <table className="w-full text-left border-collapse text-[12px]">
                      <thead className="bg-black/5 font-label text-[11px] uppercase text-light-on-surface-variant">
                        <tr>
                          <th className="px-2.5 py-1.5">Programme &amp; Semester</th>
                          <th className="px-2.5 py-1.5">Result Release Date</th>
                          <th className="px-2.5 py-1.5">Revaluation Last Date (+15 Days)</th>
                          <th className="px-2.5 py-1.5">Date Source</th>
                          <th className="px-2.5 py-1.5 text-right">15-Day Window Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-black/10">
                        {(revalDashboard.semesterWindows || []).map((w) => (
                          <tr key={`${w.courseKey}-${w.semester}`}>
                            <td className="px-2.5 py-1.5 font-label text-light-primary">
                              {w.programmeLabel} · Sem {ROMAN_SEM[w.semester] || w.semester}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono">
                              {w.releaseDate ? formatDisplayDate(w.releaseDate) : 'Pending'}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono">
                              {w.revaluationEndDate ? formatDisplayDate(w.revaluationEndDate) : '—'}
                            </td>
                            <td className="px-2.5 py-1.5 text-light-on-surface-variant">
                              {w.source || '—'}
                            </td>
                            <td className="px-2.5 py-1.5 text-right">
                              <span
                                className={`px-2 py-0.5 rounded-xs font-label text-[11px] border ${
                                  w.windowStatus === 'Open'
                                    ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                    : w.windowStatus === 'Expired'
                                      ? 'bg-red-50 text-red-900 border-red-300'
                                      : 'bg-amber-50 text-amber-900 border-amber-300'
                                }`}
                              >
                                {w.windowStatus === 'Open'
                                  ? `Open · ${w.daysRemaining ?? 0}d left`
                                  : w.windowStatus === 'Expired'
                                    ? 'Closed (15-Day Window Over)'
                                    : 'Awaiting Results'}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <p className="text-[11px] text-black/75 m-0">
                  Release dates are read automatically from the AKNU portal result upload date (<code>resultDate</code>) when results are fetched, or from the Exam Timetable&apos;s Result Declaration Date on/after the Exam Start Date. Even if no prior Exam Notification or Timetable was added, recent AKNU result uploads (within 30 days) auto-open a 15-day Revaluation session (or click <strong>Detect from AKNU Results</strong>). Fee counter payments under <strong>Revaluation Fee</strong> auto-sync here only when paid within each semester&apos;s 15-day window.
                </p>
              </div>
            )}

            {revalDashboard && (
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-1">
                <div className="p-2.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                  <div className="font-label text-label-sm text-light-on-surface-variant">
                    Applications
                  </div>
                  <div className="font-title text-title-md text-light-primary tabular-nums">
                    {revalDashboard.summary.totalApplications}
                  </div>
                </div>
                <div className="p-2.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                  <div className="font-label text-label-sm text-light-on-surface-variant">
                    Total Subjects
                  </div>
                  <div className="font-title text-title-md text-light-primary tabular-nums">
                    {revalDashboard.summary.totalSubjects}
                  </div>
                </div>
                <div className="p-2.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                  <div className="font-label text-label-sm text-light-on-surface-variant">
                    Total Due
                  </div>
                  <div className="font-title text-title-md text-light-primary tabular-nums">
                    ₹{revalDashboard.summary.totalDue.toLocaleString('en-IN')}
                  </div>
                </div>
                <div className="p-2.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                  <div className="font-label text-label-sm text-light-on-surface-variant">
                    Collected
                  </div>
                  <div className="font-title text-title-md text-emerald-800 tabular-nums">
                    ₹{revalDashboard.summary.totalPaid.toLocaleString('en-IN')}
                  </div>
                </div>
                <div className="p-2.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                  <div className="font-label text-label-sm text-light-on-surface-variant">
                    Acknowledged
                  </div>
                  <div className="font-title text-title-md text-light-primary tabular-nums">
                    {revalDashboard.summary.acknowledgedCount}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Application Builder (Only available when results are released and within 15-day window) */}
          {revalDashboard && canManage && (
            <div className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-title text-title-md text-light-primary">
                    New / Edit Revaluation Application
                  </h2>
                  <p className="font-body text-body-sm text-light-on-surface-variant">
                    Select a student, choose the released semester(s) within their 15-day window, and pick answer scripts to revalue (₹1,000 per subject).
                  </p>
                </div>
                {revalSelectedStudentId && (
                  <button
                    type="button"
                    onClick={() => {
                      setRevalSelectedStudentId('');
                      setRevalSelectedPapers([]);
                      setRevalNotes('');
                    }}
                    className="px-2.5 py-1 rounded-xs border border-light-outline-variant font-label text-label-sm text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
                  >
                    Clear Selection
                  </button>
                )}
              </div>

              {!revalDashboard.resultsReleased ? (
                <div className="p-3 rounded-sm bg-neutral-100 border border-neutral-300 font-body text-body-sm text-neutral-700">
                  Revaluation applications cannot be created until examination results are declared or uploaded for this notification.
                </div>
              ) : revalDashboard.acceptingApplications === false ? (
                <div className="p-3 rounded-sm bg-red-50 border border-red-300 font-body text-body-sm text-red-900">
                  The 15-day revaluation application window from the result release date has closed for all released semesters in this examination.
                </div>
              ) : (
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                  {/* Left: Candidate Picker */}
                  <div className="lg:col-span-5 flex flex-col gap-2">
                    <label className="font-label text-label-sm text-light-on-surface-variant">
                      Search Student (Roll No / Name)
                    </label>
                    <input
                      type="search"
                      value={revalCandidateQuery}
                      onChange={(e) => setRevalCandidateQuery(e.target.value)}
                      placeholder="Type roll no or student name..."
                      className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                    />
                    <div className="max-h-60 overflow-y-auto border border-light-outline-variant rounded-sm divide-y divide-light-outline-variant bg-white">
                      {revalFilteredCandidates.length === 0 ? (
                        <div className="p-3 font-body text-body-sm text-light-on-surface-variant">
                          No eligible students found for released semesters.
                        </div>
                      ) : (
                        revalFilteredCandidates.map((cand) => {
                          const selected = cand.studentId === revalSelectedStudentId;
                          const existing = revalDashboard.applications.find(
                            (a) => a.studentId === cand.studentId,
                          );
                          return (
                            <button
                              key={cand.studentId}
                              type="button"
                              onClick={() => selectCandidateForReval(cand.studentId)}
                              className={`w-full text-left px-3 py-2 flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                                selected
                                  ? 'bg-[#002147] text-white'
                                  : 'hover:bg-light-surface-container-low text-light-on-surface'
                              }`}
                            >
                              <div className="min-w-0">
                                <div className="font-label text-label-sm truncate">
                                  {cand.fullName}
                                </div>
                                <div
                                  className={`font-mono text-[11px] ${
                                    selected ? 'text-white/80' : 'text-light-on-surface-variant'
                                  }`}
                                >
                                  {cand.regNo} · {cand.batch} · Sem{' '}
                                  {cand.availableSemesters.map((s) => ROMAN_SEM[s] || s).join(', ')}
                                </div>
                              </div>
                              {existing && (
                                <span
                                  className={`px-1.5 py-0.5 rounded-xs font-label text-[10px] shrink-0 ${
                                    selected
                                      ? 'bg-white/20 text-white'
                                      : 'bg-light-tertiary-container text-light-on-tertiary-container'
                                  }`}
                                >
                                  {existing.status}
                                </span>
                              )}
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>

                  {/* Right: Semester & Subject Selection */}
                  <div className="lg:col-span-7 flex flex-col gap-3">
                    {!revalSelectedCandidate ? (
                      <div className="h-full min-h-[180px] rounded-sm border border-dashed border-light-outline-variant bg-light-surface-container-low/40 flex items-center justify-center p-4 text-center font-body text-body-sm text-light-on-surface-variant">
                        Select a student on the left to choose their released semester(s) and subjects for revaluation.
                      </div>
                    ) : (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-light-outline-variant">
                          <div>
                            <div className="font-label text-label-md text-light-primary">
                              {revalSelectedCandidate.fullName} ({revalSelectedCandidate.regNo})
                            </div>
                            <div className="font-body text-body-sm text-light-on-surface-variant">
                              {revalSelectedCandidate.course} · {revalSelectedCandidate.batch}
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            <button
                              type="button"
                              onClick={() => setRevalSemesterFilter('ALL')}
                              className={`px-2 py-1 rounded-xs font-label text-label-sm border cursor-pointer ${
                                revalSemesterFilter === 'ALL'
                                  ? 'bg-light-primary text-white border-light-primary'
                                  : 'bg-white border-light-outline-variant'
                              }`}
                            >
                              All Semesters
                            </button>
                            {revalSelectedCandidate.availableSemesters.map((sem) => (
                              <button
                                key={sem}
                                type="button"
                                onClick={() => setRevalSemesterFilter(sem)}
                                className={`px-2 py-1 rounded-xs font-label text-label-sm border cursor-pointer ${
                                  revalSemesterFilter === sem
                                    ? 'bg-light-primary text-white border-light-primary'
                                    : 'bg-white border-light-outline-variant'
                                }`}
                              >
                                Sem {ROMAN_SEM[sem] || sem}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="max-h-64 overflow-y-auto flex flex-col gap-3 pr-1">
                          {revalSelectedCandidate.availableSemesters
                            .filter(
                              (sem) => revalSemesterFilter === 'ALL' || sem === revalSemesterFilter,
                            )
                            .map((sem) => {
                              const papers = revalSelectedCandidate.subjectsBySemester[sem] || [];
                              const candCourseKey = courseKeyOf(
                                revalSelectedCandidate.course,
                                revalSelectedCandidate.regNo,
                              );
                              const semWin = revalWindowByKey.get(`${candCourseKey}|${sem}`);
                              const semOpen = !semWin || semWin.windowStatus === 'Open';
                              return (
                                <div
                                  key={sem}
                                  className="border border-light-outline-variant rounded-sm overflow-hidden"
                                >
                                  <div className="px-3 py-1.5 bg-light-surface-container-low border-b border-light-outline-variant flex flex-wrap items-center justify-between gap-2 font-label text-label-sm text-light-primary">
                                    <span>
                                      Semester {ROMAN_SEM[sem] || sem} ({papers.length} subject
                                      {papers.length === 1 ? '' : 's'})
                                    </span>
                                    {semWin && semWin.releaseDate && (
                                      <span
                                        className={`font-mono text-[11px] ${
                                          semOpen ? 'text-emerald-800' : 'text-red-800'
                                        }`}
                                      >
                                        Released {formatDisplayDate(semWin.releaseDate)} · Last Date{' '}
                                        {formatDisplayDate(semWin.revaluationEndDate)}{' '}
                                        {semOpen
                                          ? `(${semWin.daysRemaining ?? 0}d left)`
                                          : '(15-day window closed)'}
                                      </span>
                                    )}
                                  </div>
                                  <div className="divide-y divide-light-outline-variant bg-white">
                                    {papers.map((p) => {
                                      const checked = revalSelectedPapers.some(
                                        (sp) =>
                                          sp.semester === p.semester &&
                                          sp.paperCode === p.paperCode,
                                      );
                                      return (
                                        <label
                                          key={`${p.semester}-${p.paperCode}`}
                                          className={`px-3 py-1.5 flex items-center justify-between gap-3 ${
                                            !semOpen && !checked
                                              ? 'opacity-50 cursor-not-allowed bg-neutral-50'
                                              : checked
                                                ? 'bg-blue-50/70 cursor-pointer'
                                                : 'hover:bg-neutral-50 cursor-pointer'
                                          }`}
                                        >
                                          <div className="flex items-center gap-2.5 min-w-0">
                                            <input
                                              type="checkbox"
                                              disabled={!semOpen && !checked}
                                              checked={checked}
                                              onChange={(e) => {
                                                if (e.target.checked) {
                                                  if (!semOpen) return;
                                                  setRevalSelectedPapers((prev) => [
                                                    ...prev,
                                                    {
                                                      semester: p.semester,
                                                      paperCode: p.paperCode,
                                                      paperName: p.paperName,
                                                      paperType: p.paperType,
                                                      grade: p.grade,
                                                      totalMarks: p.totalMarks,
                                                      status: p.status,
                                                    },
                                                  ]);
                                                } else {
                                                  setRevalSelectedPapers((prev) =>
                                                    prev.filter(
                                                      (sp) =>
                                                        !(
                                                          sp.semester === p.semester &&
                                                          sp.paperCode === p.paperCode
                                                        ),
                                                    ),
                                                  );
                                                }
                                              }}
                                            />
                                            <span className="font-mono text-label-sm text-light-primary shrink-0">
                                              {p.paperCode}
                                            </span>
                                            <span className="font-body text-body-sm text-light-on-surface truncate">
                                              {p.paperName}
                                            </span>
                                          </div>
                                          <div className="flex items-center gap-2 shrink-0 font-mono text-[11px] text-light-on-surface-variant">
                                            {typeof p.totalMarks === 'number' && (
                                              <span>{p.totalMarks}/100</span>
                                            )}
                                            {p.grade && <span>{p.grade}</span>}
                                            {p.status && (
                                              <span
                                                className={`px-1.5 py-0.5 rounded-xs ${
                                                  p.status === 'Pass'
                                                    ? 'bg-emerald-50 text-emerald-800'
                                                    : 'bg-red-50 text-red-800'
                                                }`}
                                              >
                                                {p.status}
                                              </span>
                                            )}
                                          </div>
                                        </label>
                                      );
                                    })}
                                  </div>
                                </div>
                              );
                            })}
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-light-outline-variant">
                          <div className="flex flex-col gap-0.5">
                            <span className="font-label text-label-md text-light-primary tabular-nums">
                              Selected: {revalSelectedPapers.length} subject
                              {revalSelectedPapers.length === 1 ? '' : 's'} · Fee:{' '}
                              ₹{(revalSelectedPapers.length * 1000).toLocaleString('en-IN')}
                            </span>
                            {hasExpiredSelection && (
                              <span className="text-[11px] text-red-700">
                                Deselect expired-semester subjects before saving.
                              </span>
                            )}
                            <input
                              type="text"
                              value={revalNotes}
                              onChange={(e) => setRevalNotes(e.target.value)}
                              placeholder="Optional remarks / application reference"
                              className="mt-1 px-2.5 py-1 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm w-72"
                            />
                          </div>
                          <button
                            type="button"
                            disabled={
                              savingRevalApp ||
                              revalSelectedPapers.length === 0 ||
                              hasExpiredSelection
                            }
                            onClick={async () => {
                              if (!activeRevalNotificationId || !revalSelectedCandidate) return;
                              setSavingRevalApp(true);
                              try {
                                await saveRevaluationApplication(activeRevalNotificationId, {
                                  studentId: revalSelectedCandidate.studentId,
                                  rollNo: revalSelectedCandidate.regNo,
                                  selectedPapers: revalSelectedPapers.map((p) => ({
                                    semester: p.semester,
                                    paperCode: p.paperCode,
                                    paperName: p.paperName,
                                  })),
                                  notes: revalNotes,
                                });
                                await loadRevaluationData({ silent: true });
                              } finally {
                                setSavingRevalApp(false);
                              }
                            }}
                            className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-50"
                          >
                            {savingRevalApp ? 'Saving...' : 'Save Revaluation Application'}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Revaluation Applications Table */}
          {revalDashboard && (
            <div className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-title text-title-md text-light-primary">
                  Revaluation Applications ({filteredRevalApplications.length})
                </h3>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={revalStatusFilter}
                    onChange={(e) =>
                      setRevalStatusFilter(
                        e.target.value as 'ALL' | 'Applied' | 'Paid' | 'Acknowledged',
                      )
                    }
                    className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                  >
                    <option value="ALL">All Statuses</option>
                    <option value="Applied">Applied (Pending Payment)</option>
                    <option value="Paid">Paid (Ready for Ack)</option>
                    <option value="Acknowledged">Acknowledged</option>
                  </select>
                  <input
                    type="search"
                    value={revalSearchInput}
                    onChange={(e) => setRevalSearchInput(e.target.value)}
                    placeholder="Search roll no, name, receipt, paper..."
                    className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm w-64"
                  />
                </div>
              </div>

              {filteredRevalApplications.length === 0 ? (
                <div className="p-6 text-center font-body text-body-md text-light-on-surface-variant border border-light-outline-variant rounded-sm">
                  No revaluation applications recorded yet for this examination.
                </div>
              ) : (
                <div className="overflow-x-auto border border-light-outline-variant rounded-sm">
                  <table className="w-full text-left border-collapse">
                    <thead className="bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant uppercase">
                      <tr>
                        <th className="px-3 py-2">Student</th>
                        <th className="px-3 py-2">Semesters &amp; Subjects</th>
                        <th className="px-3 py-2 text-right">Fee Due / Paid</th>
                        <th className="px-3 py-2">Receipts &amp; Tx Refs</th>
                        <th className="px-3 py-2">Status</th>
                        <th className="px-3 py-2">RV Outcome</th>
                        <th className="px-3 py-2 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                      {filteredRevalApplications.map((app) => {
                        const matchedAck = (revalDashboard.acknowledgements || []).find(
                          (a) =>
                            a.applicationId === app.id &&
                            a.status === 'Issued',
                        );
                        return (
                          <tr key={app.id} data-nav-row-id={app.id}>
                            <td className="px-3 py-2.5">
                              <div className="font-label text-label-md text-light-primary">
                                {app.fullName}
                              </div>
                              <div className="font-mono text-label-sm text-light-on-surface-variant">
                                {app.rollNo} · {app.batch}
                              </div>
                            </td>
                            <td className="px-3 py-2.5">
                              <div className="font-label text-label-sm text-light-primary">
                                Sem {app.semesters.map((s) => ROMAN_SEM[s] || s).join(', ')} (
                                {app.subjectCount} subj)
                              </div>
                              <div className="text-[12px] text-light-on-surface-variant max-w-md">
                                {app.selectedPapers
                                  .map((p) => `${p.paperCode} ${p.paperName}`)
                                  .join(' · ')}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-right tabular-nums">
                              <div className="font-label text-light-primary">
                                Due: ₹{app.feeDue.toLocaleString('en-IN')}
                              </div>
                              <div className="text-[12px] text-emerald-800">
                                Paid: ₹{app.feePaid.toLocaleString('en-IN')}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 font-mono text-[11px]">
                              <div>
                                {app.receiptNos.length > 0 ? app.receiptNos.join(', ') : '—'}
                              </div>
                              {app.transactionIds.length > 0 && (
                                <div className="text-light-on-surface-variant">
                                  Ref: {app.transactionIds.join(', ')}
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              <span
                                className={`px-2 py-0.5 rounded-xs border font-label text-label-sm ${
                                  app.status === 'Acknowledged'
                                    ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                    : app.status === 'Paid'
                                      ? 'bg-blue-50 text-blue-900 border-blue-300'
                                      : 'bg-amber-50 text-amber-900 border-amber-300'
                                }`}
                              >
                                {app.status}
                              </span>
                              {app.acknowledgementNo && (
                                <div className="font-mono text-[11px] text-light-primary mt-0.5">
                                  {app.acknowledgementNo}
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-2.5 text-[11px]">
                              <div className="font-label font-semibold">
                                {app.rvOutcomeSummary === 'Cleared' ? (
                                  <span className="text-emerald-800">Cleared</span>
                                ) : app.rvOutcomeSummary === 'Changed' ? (
                                  <span className="text-blue-800">Grade Changed</span>
                                ) : (
                                  <span className="text-light-on-surface-variant">No Change</span>
                                )}
                              </div>
                              <div className="space-y-0.5 mt-0.5 font-mono text-light-on-surface-variant">
                                {app.selectedPapers.map((p) => {
                                  const before = p.grade || p.status || '—';
                                  const current = p.currentGrade || p.currentStatus || before;
                                  const changed =
                                    p.outcomeStatus === 'Cleared via RV' ||
                                    p.outcomeStatus === 'Cleared' ||
                                    p.outcomeStatus === 'Grade Changed';
                                  return (
                                    <div key={`${p.semester}-${p.paperCode}`}>
                                      {p.paperCode}: {before} →{' '}
                                      <span className={changed ? 'font-bold text-emerald-800' : ''}>
                                        {current}
                                      </span>
                                      {p.outcomeStatus === 'Cleared via RV' ? ' (RV)' : ''}
                                    </div>
                                  );
                                })}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-right whitespace-nowrap">
                              <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                                {canManage && (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => selectCandidateForReval(app.studentId)}
                                      className="px-2 py-1 rounded-xs border border-light-outline-variant bg-white font-label text-label-sm text-light-primary cursor-pointer"
                                    >
                                      Edit
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setRevalAttachTargetId(app.id);
                                        setRevalAttachFeeId('');
                                        setRevalAttachAmount('');
                                        setRevalAttachReason('');
                                        setRevalUnlinkReason('');
                                      }}
                                      className="px-2 py-1 rounded-xs border border-light-outline-variant bg-white font-label text-label-sm text-light-primary cursor-pointer"
                                    >
                                      Receipts ({app.allocations.length})
                                    </button>
                                  </>
                                )}
                                {matchedAck ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      commitRevalQuery(
                                        { rvAckId: matchedAck.id },
                                        { push: true, highlightId: app.id },
                                      )
                                    }
                                    className="px-2.5 py-1 rounded-xs bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer"
                                  >
                                    View / Print
                                  </button>
                                ) : (
                                  canManage &&
                                  app.feePaid >= app.feeDue &&
                                  app.feeDue > 0 && (
                                    <button
                                      type="button"
                                      onClick={async () => {
                                        if (!activeRevalNotificationId) return;
                                        const issued = await issueRevaluationAcknowledgement(
                                          activeRevalNotificationId,
                                          { applicationId: app.id },
                                        );
                                        await loadRevaluationData({ silent: true });
                                        commitRevalQuery(
                                          { rvAckId: issued.id },
                                          { push: true, highlightId: issued.id },
                                        );
                                      }}
                                      className="px-2.5 py-1 rounded-xs bg-emerald-700 text-white font-label text-label-sm cursor-pointer"
                                    >
                                      Issue Ack
                                    </button>
                                  )
                                )}
                                {canManage && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setRevalWithdrawTarget(app);
                                      setRevalWithdrawReason('');
                                    }}
                                    className="px-2 py-1 rounded-xs border border-red-300 bg-red-50 text-red-900 font-label text-label-sm cursor-pointer"
                                  >
                                    Withdraw
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* Revaluation Acknowledgements & Counter Receipts */}
          {revalDashboard && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-title text-title-sm text-light-primary">
                    Revaluation Acknowledgements ({revalDashboard.acknowledgements.length})
                  </h3>
                  <label className="inline-flex items-center gap-1.5 font-label text-label-sm cursor-pointer">
                    <input
                      type="checkbox"
                      checked={revalShowHiddenAcks}
                      onChange={(e) => setRevalShowHiddenAcks(e.target.checked)}
                    />
                    <span>Show hidden / voided</span>
                  </label>
                </div>
                <div className="divide-y divide-light-outline-variant border border-light-outline-variant rounded-sm max-h-72 overflow-y-auto">
                  {revalDashboard.acknowledgements.length === 0 ? (
                    <div className="p-4 text-center font-body text-body-sm text-light-on-surface-variant">
                      No revaluation acknowledgements issued yet.
                    </div>
                  ) : (
                    revalDashboard.acknowledgements.map((ack) => (
                      <div
                        key={ack.id}
                        className="px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                      >
                        <div>
                          <div className="font-mono text-label-sm text-light-primary">
                            {ack.acknowledgementNo} · {ack.rollNo}
                          </div>
                          <div className="text-[11px] text-light-on-surface-variant">
                            {formatAckDateTime(ack.issuedAt)} · ₹
                            {ack.totalFeePaid.toLocaleString('en-IN')} · {ack.selectedPapers.length}{' '}
                            subj ({ack.status})
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <a
                            href={`/verify?ack=${encodeURIComponent(ack.acknowledgementNo)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-2 py-1 rounded-xs border border-[#002147] text-[#002147] font-label text-[11px]"
                          >
                            Verify
                          </a>
                          <button
                            type="button"
                            onClick={() =>
                              commitRevalQuery({ rvAckId: ack.id }, { push: true })
                            }
                            className="px-2 py-1 rounded-xs bg-light-primary text-light-on-primary font-label text-[11px] cursor-pointer"
                          >
                            View / Print
                          </button>
                          {canEdit && ack.status === 'Voided' && !ack.hiddenAt && (
                            <button
                              type="button"
                              onClick={() => {
                                setRevalHideAckTarget(ack);
                                setRevalHideAckReason('');
                              }}
                              className="px-2 py-1 rounded-xs border border-red-300 bg-red-50 text-red-900 font-label text-[11px] cursor-pointer"
                            >
                              Hide
                            </button>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-2.5">
                <h3 className="font-title text-title-sm text-light-primary">
                  Synced Revaluation Fee Receipts ({revalDashboard.receipts.length})
                </h3>
                <div className="divide-y divide-light-outline-variant border border-light-outline-variant rounded-sm max-h-72 overflow-y-auto">
                  {revalDashboard.receipts.length === 0 ? (
                    <div className="p-4 text-center font-body text-body-sm text-light-on-surface-variant">
                      No Revaluation Fee counter receipts synced yet.
                    </div>
                  ) : (
                    revalDashboard.receipts.map((rec) => (
                      <div
                        key={rec.id}
                        className="px-3 py-2 flex items-center justify-between gap-2 text-body-sm"
                      >
                        <div className="min-w-0">
                          <div className="font-mono text-label-sm text-light-primary">
                            {rec.receiptNo} · {rec.rollNo}
                          </div>
                          <div className="text-[11px] text-light-on-surface-variant truncate">
                            {rec.studentName} · {rec.receiptDate} · Ref: {rec.paymentRef || '—'}
                          </div>
                        </div>
                        <div className="text-right shrink-0 tabular-nums">
                          <div className="font-label text-label-sm text-light-primary">
                            ₹{rec.amount.toLocaleString('en-IN')}
                          </div>
                          <div
                            className={`text-[11px] ${
                              rec.unallocatedAmount > 0 ? 'text-amber-800' : 'text-emerald-800'
                            }`}
                          >
                            {rec.unallocatedAmount > 0
                              ? `Unallocated ₹${rec.unallocatedAmount.toLocaleString('en-IN')}`
                              : 'Allocated'}
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Revaluation Acknowledgement View / Print Modal */}
          <ExamAcknowledgementModal
            revaluationAcknowledgement={selectedRevalAckModal}
            notification={revalDashboard?.notification || null}
            studentMeta={
              selectedRevalAckModal
                ? studentLookupById.get(selectedRevalAckModal.studentId) || null
                : null
            }
            canVoid={canEdit}
            onClose={() => goBack('exams/revaluation')}
            onVoid={async (ackId, opts) => {
              if (!activeRevalNotificationId) return;
              const resp = await voidRevaluationAcknowledgement(
                activeRevalNotificationId,
                ackId,
                opts,
              );
              await loadRevaluationData({ silent: true });
              const nextAck = resp.reissued || resp.voided;
              if (nextAck) {
                commitRevalQuery({ rvAckId: nextAck.id });
              }
            }}
          />

          {/* Attach / Unlink Revaluation Receipt Modal */}
          {revalAttachTarget && revalDashboard && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Manage revaluation fee receipts"
              className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
              onClick={(e) => {
                if (e.target === e.currentTarget && !busyRevalAttach) setRevalAttachTargetId(null);
              }}
            >
              <div className="w-full max-w-2xl rounded-sm bg-white border-2 border-[#002147] p-5 flex flex-col gap-3 max-h-[85vh] overflow-y-auto">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="font-title text-title-md text-[#002147]">
                      Revaluation Fee Receipts — {revalAttachTarget.fullName}
                    </h3>
                    <p className="font-body text-body-sm text-light-on-surface-variant">
                      {revalAttachTarget.rollNo} · Due ₹
                      {revalAttachTarget.feeDue.toLocaleString('en-IN')} · Paid ₹
                      {revalAttachTarget.feePaid.toLocaleString('en-IN')}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setRevalAttachTargetId(null)}
                    className="px-2.5 py-1 rounded-xs border border-light-outline-variant font-label text-label-sm cursor-pointer"
                  >
                    Close
                  </button>
                </div>

                {revalAttachTarget.allocations.length > 0 && (
                  <div className="border border-light-outline-variant rounded-sm p-3 flex flex-col gap-2">
                    <div className="font-label text-label-sm text-light-primary">
                      Attached Receipts
                    </div>
                    <input
                      type="text"
                      value={revalUnlinkReason}
                      onChange={(e) => setRevalUnlinkReason(e.target.value)}
                      placeholder="Mandatory reason before unlinking a receipt..."
                      className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant font-body text-body-sm"
                    />
                    {revalAttachTarget.allocations.map((al) => (
                      <div
                        key={al.allocationId}
                        className="flex items-center justify-between gap-2 text-body-sm border-t border-light-outline-variant pt-2"
                      >
                        <span className="font-mono">
                          {al.receiptNo} · {al.receiptDate} · ₹
                          {al.allocatedAmount.toLocaleString('en-IN')} ({al.matchMode})
                        </span>
                        <button
                          type="button"
                          disabled={busyRevalAttach || !revalUnlinkReason.trim()}
                          onClick={async () => {
                            if (!activeRevalNotificationId || !revalUnlinkReason.trim()) return;
                            setBusyRevalAttach(true);
                            try {
                              await unlinkRevaluationPayment(activeRevalNotificationId, {
                                allocationId: al.allocationId,
                                reason: revalUnlinkReason.trim(),
                              });
                              setRevalUnlinkReason('');
                              await loadRevaluationData({ silent: true });
                            } finally {
                              setBusyRevalAttach(false);
                            }
                          }}
                          className="px-2 py-1 rounded-xs border border-red-300 bg-red-50 text-red-900 font-label text-label-sm cursor-pointer disabled:opacity-40"
                        >
                          Unlink
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="border border-light-outline-variant rounded-sm p-3 flex flex-col gap-2">
                  <div className="font-label text-label-sm text-light-primary">
                    Attach Unallocated Revaluation Fee Receipt
                  </div>
                  <select
                    value={revalAttachFeeId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setRevalAttachFeeId(nextId);
                      const rec = revalDashboard.receipts.find((r) => r.id === nextId);
                      if (rec) {
                        const remDue = Math.max(
                          0,
                          revalAttachTarget.feeDue - revalAttachTarget.feePaid,
                        );
                        setRevalAttachAmount(
                          String(remDue > 0 ? Math.min(rec.unallocatedAmount, remDue) : rec.unallocatedAmount),
                        );
                      }
                    }}
                    className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                  >
                    <option value="">Select receipt with available balance...</option>
                    {revalDashboard.receipts
                      .filter((r) => r.unallocatedAmount > 0)
                      .sort((a, b) => {
                        const aMatch = a.rollNo === revalAttachTarget.rollNo ? 0 : 1;
                        const bMatch = b.rollNo === revalAttachTarget.rollNo ? 0 : 1;
                        return aMatch - bMatch;
                      })
                      .map((rec) => (
                        <option key={rec.id} value={rec.id}>
                          {rec.receiptNo} · {rec.rollNo} · {rec.studentName} · Available ₹
                          {rec.unallocatedAmount.toLocaleString('en-IN')}
                        </option>
                      ))}
                  </select>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      type="number"
                      min={1}
                      value={revalAttachAmount}
                      onChange={(e) => setRevalAttachAmount(e.target.value)}
                      placeholder="Amount (₹)"
                      className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant font-body text-body-sm"
                    />
                    <input
                      type="text"
                      value={revalAttachReason}
                      onChange={(e) => setRevalAttachReason(e.target.value)}
                      placeholder="Mandatory reason for manual attach *"
                      className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant font-body text-body-sm"
                    />
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={
                        busyRevalAttach || !revalAttachFeeId || !revalAttachReason.trim()
                      }
                      onClick={async () => {
                        if (
                          !activeRevalNotificationId ||
                          !revalAttachFeeId ||
                          !revalAttachReason.trim()
                        ) {
                          return;
                        }
                        setBusyRevalAttach(true);
                        try {
                          await attachRevaluationPayment(activeRevalNotificationId, {
                            applicationId: revalAttachTarget.id,
                            examFeeId: revalAttachFeeId,
                            amount: Number(revalAttachAmount) || undefined,
                            reason: revalAttachReason.trim(),
                          });
                          setRevalAttachFeeId('');
                          setRevalAttachAmount('');
                          setRevalAttachReason('');
                          await loadRevaluationData({ silent: true });
                        } finally {
                          setBusyRevalAttach(false);
                        }
                      }}
                      className="px-3.5 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer disabled:opacity-40"
                    >
                      Attach Receipt
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Withdraw Application Modal */}
          {revalWithdrawTarget && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Withdraw revaluation application"
              className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
              onClick={(e) => {
                if (e.target === e.currentTarget && !busyRevalWithdraw) setRevalWithdrawTarget(null);
              }}
            >
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const clean = revalWithdrawReason.trim();
                  if (!clean || !activeRevalNotificationId) return;
                  setBusyRevalWithdraw(true);
                  try {
                    await deleteRevaluationApplication(
                      activeRevalNotificationId,
                      revalWithdrawTarget.id,
                      clean,
                    );
                    setRevalWithdrawTarget(null);
                    setRevalWithdrawReason('');
                    await loadRevaluationData({ silent: true });
                  } finally {
                    setBusyRevalWithdraw(false);
                  }
                }}
                className="w-full max-w-md rounded-sm bg-white border-2 border-[#002147] p-5 flex flex-col gap-3"
              >
                <div className="font-title text-title-md text-[#002147]">
                  Withdraw Revaluation Application
                </div>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Withdraw application for <strong>{revalWithdrawTarget.fullName}</strong> (
                  {revalWithdrawTarget.rollNo}). Note: paid/acknowledged applications cannot be
                  withdrawn until receipts/acks are reversed.
                </p>
                <input
                  type="text"
                  required
                  value={revalWithdrawReason}
                  onChange={(e) => setRevalWithdrawReason(e.target.value)}
                  placeholder="Mandatory withdrawal reason *"
                  className="px-3 py-2 rounded-sm border border-light-outline-variant font-body text-body-md"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    disabled={busyRevalWithdraw}
                    onClick={() => setRevalWithdrawTarget(null)}
                    className="px-3 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-sm cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={busyRevalWithdraw || !revalWithdrawReason.trim()}
                    className="px-3 py-1.5 rounded-sm bg-red-700 text-white font-label text-label-sm cursor-pointer disabled:opacity-50"
                  >
                    {busyRevalWithdraw ? 'Withdrawing...' : 'Confirm Withdraw'}
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* Hide Voided Revaluation Acknowledgement Modal */}
          {revalHideAckTarget && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Hide voided revaluation acknowledgement"
              className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
              onClick={(e) => {
                if (e.target === e.currentTarget && !busyRevalHideAck) setRevalHideAckTarget(null);
              }}
            >
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const clean = revalHideAckReason.trim();
                  if (!clean || !activeRevalNotificationId) return;
                  setBusyRevalHideAck(true);
                  try {
                    await hideRevaluationAcknowledgement(
                      activeRevalNotificationId,
                      revalHideAckTarget.id,
                      clean,
                    );
                    setRevalHideAckTarget(null);
                    setRevalHideAckReason('');
                    await loadRevaluationData({ silent: true });
                  } finally {
                    setBusyRevalHideAck(false);
                  }
                }}
                className="w-full max-w-md rounded-sm bg-white border-2 border-[#002147] p-5 flex flex-col gap-3"
              >
                <div className="font-title text-title-md text-[#002147]">
                  Hide Voided Acknowledgement
                </div>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Hide <strong>{revalHideAckTarget.acknowledgementNo}</strong> from the default
                  revaluation acknowledgements list.
                </p>
                <input
                  type="text"
                  required
                  value={revalHideAckReason}
                  onChange={(e) => setRevalHideAckReason(e.target.value)}
                  placeholder="Mandatory reason *"
                  className="px-3 py-2 rounded-sm border border-light-outline-variant font-body text-body-md"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    disabled={busyRevalHideAck}
                    onClick={() => setRevalHideAckTarget(null)}
                    className="px-3 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-sm cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={busyRevalHideAck || !revalHideAckReason.trim()}
                    className="px-3 py-1.5 rounded-sm bg-red-700 text-white font-label text-label-sm cursor-pointer disabled:opacity-50"
                  >
                    Confirm Hide
                  </button>
                </div>
              </form>
            </div>
          )}
        </div>
      )}

      {hubSection === 'reports' && (
        <div className="flex flex-col gap-4">
          <div className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <label className="font-label text-label-md text-light-on-surface-variant">
                Notification:
              </label>
              <select
                value={selectedNotificationId}
                onChange={(e) => handleSelectNotification(e.target.value)}
                className="min-w-[260px] px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
              >
                {examNotifications.length === 0 ? (
                  <option value="">No notifications</option>
                ) : (
                  examNotifications.map((n) => (
                    <option key={n.id} value={n.id}>
                      [{n.status.toUpperCase()}] {stripBbaFromText(n.title)}
                    </option>
                  ))
                )}
              </select>
              <button
                type="button"
                disabled={loadingDdReport || !selectedNotificationId}
                onClick={() => void loadDdReportForSelected()}
                className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-low font-label text-label-sm text-light-primary cursor-pointer disabled:opacity-50"
              >
                {loadingDdReport ? 'Refreshing…' : 'Refresh DD Report'}
              </button>
            </div>

            {ddReport && (
              <button
                type="button"
                onClick={() => exportNotificationDdReportExcel(ddReport)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  download
                </span>
                Download DD Excel
              </button>
            )}
          </div>

          {ddReportError && (
            <div className="p-4 rounded-sm bg-red-50 border border-red-300 text-red-900 font-body text-body-sm">
              {ddReportError}
            </div>
          )}

          {loadingDdReport && !ddReport ? (
            <div className="p-8 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-center font-body text-body-md text-light-on-surface-variant">
              Calculating University DD summary and missing register number list…
            </div>
          ) : !ddReport ? (
            <div className="p-8 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-center font-body text-body-md text-light-on-surface-variant">
              Select an exam notification to view its University DD report.
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                <div className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant">
                  <div className="font-label text-label-sm uppercase text-light-on-surface-variant">
                    Eligible Candidates
                  </div>
                  <div className="font-headline text-headline-md text-light-on-surface tabular-nums mt-1">
                    {ddReport.summary.totalCandidates}
                  </div>
                  <div className="font-body text-body-sm text-light-on-surface-variant tabular-nums">
                    {ddReport.summary.paidOrAckCandidates} paid / ack
                  </div>
                </div>

                <div className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant">
                  <div className="font-label text-label-sm uppercase text-light-on-surface-variant">
                    Missing Register No
                  </div>
                  <div
                    className={`font-headline text-headline-md tabular-nums mt-1 ${
                      ddReport.summary.missingRegNoCandidates > 0
                        ? 'text-amber-800'
                        : 'text-emerald-700'
                    }`}
                  >
                    {ddReport.summary.missingRegNoCandidates}
                  </div>
                  <div className="font-body text-body-sm text-light-on-surface-variant">
                    Awaiting university allotment
                  </div>
                </div>

                <div className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant">
                  <div className="font-label text-label-sm uppercase text-light-on-surface-variant">
                    Regular DD Total
                  </div>
                  <div className="font-headline text-headline-md text-light-primary tabular-nums mt-1">
                    ₹{ddReport.summary.regularPaidTotal.toLocaleString('en-IN')}
                  </div>
                  <div className="font-body text-body-sm text-light-on-surface-variant tabular-nums">
                    Due ₹{ddReport.summary.regularExpectedTotal.toLocaleString('en-IN')} (
                    {ddReport.summary.regularCandidateCount})
                  </div>
                </div>

                <div className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant">
                  <div className="font-label text-label-sm uppercase text-light-on-surface-variant">
                    Supplementary DD Total
                  </div>
                  <div className="font-headline text-headline-md text-light-primary tabular-nums mt-1">
                    ₹{ddReport.summary.supplementaryPaidTotal.toLocaleString('en-IN')}
                  </div>
                  <div className="font-body text-body-sm text-light-on-surface-variant tabular-nums">
                    Due ₹{ddReport.summary.supplementaryExpectedTotal.toLocaleString('en-IN')} (
                    {ddReport.summary.supplementaryCandidateCount})
                  </div>
                </div>

                <div className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant">
                  <div className="font-label text-label-sm uppercase text-light-on-surface-variant">
                    Grand Collected / Due
                  </div>
                  <div className="font-headline text-headline-md text-emerald-800 tabular-nums mt-1">
                    ₹{ddReport.summary.grandPaidTotal.toLocaleString('en-IN')}
                  </div>
                  <div className="font-body text-body-sm text-light-on-surface-variant tabular-nums">
                    Expected ₹{ddReport.summary.grandExpectedTotal.toLocaleString('en-IN')}
                  </div>
                </div>
              </div>

              <section className="rounded-sm bg-light-surface-container-lowest border border-light-outline-variant overflow-hidden">
                <div className="px-4 py-3 border-b border-light-outline-variant">
                  <h3 className="font-title text-title-sm text-light-on-surface">
                    Programme &amp; Batch DD Breakdown (
                    {ddReport.breakdownByProgrammeBatch.length})
                  </h3>
                  <p className="font-body text-body-sm text-light-on-surface-variant">
                    {stripBbaFromText(ddReport.notification.title)}
                    {ddReport.notification.reference ? ` · ${ddReport.notification.reference}` : ''}
                  </p>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead className="bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant uppercase">
                      <tr>
                        <th className="px-3 py-2">Programme</th>
                        <th className="px-3 py-2">Batch</th>
                        <th className="px-3 py-2">Kind</th>
                        <th className="px-3 py-2">Semester</th>
                        <th className="px-3 py-2 text-right">Candidates</th>
                        <th className="px-3 py-2 text-right">Paid / Ack</th>
                        <th className="px-3 py-2 text-right">Missing Reg No</th>
                        <th className="px-3 py-2 text-right">Expected Fee</th>
                        <th className="px-3 py-2 text-right">Collected Fee</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                      {ddReport.breakdownByProgrammeBatch.length === 0 ? (
                        <tr>
                          <td
                            colSpan={9}
                            className="px-4 py-6 text-center text-light-on-surface-variant"
                          >
                            No candidate cohorts found for this notification.
                          </td>
                        </tr>
                      ) : (
                        ddReport.breakdownByProgrammeBatch.map((row, idx) => (
                          <tr
                            key={`${row.programme}-${row.batch}-${row.kind}-${row.semesterLabel}-${idx}`}
                            className="hover:bg-light-surface-container-low/40"
                          >
                            <td className="px-3 py-2 font-medium">{row.programme}</td>
                            <td className="px-3 py-2 font-mono">{row.batch}</td>
                            <td className="px-3 py-2">
                              <span
                                className={`px-2 py-0.5 rounded-xs text-[11px] font-label ${
                                  row.kind === 'Regular'
                                    ? 'bg-light-primary text-light-on-primary'
                                    : 'bg-light-tertiary-container text-light-on-tertiary-container'
                                }`}
                              >
                                {row.kind}
                              </span>
                            </td>
                            <td className="px-3 py-2">{row.semesterLabel}</td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {row.candidateCount}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">{row.paidCount}</td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {row.missingRegNoCount > 0 ? (
                                <span className="font-semibold text-amber-800">
                                  {row.missingRegNoCount}
                                </span>
                              ) : (
                                0
                              )}
                            </td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums">
                              ₹{row.expectedTotal.toLocaleString('en-IN')}
                            </td>
                            <td className="px-3 py-2 text-right font-mono font-semibold tabular-nums">
                              ₹{row.paidTotal.toLocaleString('en-IN')}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="rounded-sm bg-light-surface-container-lowest border border-light-outline-variant overflow-hidden">
                <div className="px-4 py-3 border-b border-light-outline-variant flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="font-title text-title-sm text-light-on-surface">
                      Candidates Missing Register Number ({ddReport.missingRegNoStudents.length})
                    </h3>
                    <p className="font-body text-body-sm text-light-on-surface-variant">
                      First-year or pending-allotment candidates included in DD calculations (Aadhaar shown masked).
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => navigate('upload', { query: { tab: 'reg-no-mapping' } })}
                    className="font-label text-label-sm text-light-primary hover:underline cursor-pointer"
                  >
                    Map Register Numbers →
                  </button>
                </div>
                {ddReport.missingRegNoStudents.length === 0 ? (
                  <div className="p-6 text-center font-body text-body-sm text-emerald-800">
                    All eligible candidates in this notification already have university register numbers mapped.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead className="bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant uppercase">
                        <tr>
                          <th className="px-3 py-2">Register No</th>
                          <th className="px-3 py-2">Admission No</th>
                          <th className="px-3 py-2">Student Name</th>
                          <th className="px-3 py-2">Course &amp; Batch</th>
                          <th className="px-3 py-2">Aadhaar (Masked)</th>
                          <th className="px-3 py-2">Appearance</th>
                          <th className="px-3 py-2 text-right">Due</th>
                          <th className="px-3 py-2 text-right">Paid</th>
                          <th className="px-3 py-2">Status / Ack</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                        {ddReport.missingRegNoStudents.map((stu) => (
                          <tr
                            key={stu.studentId}
                            className="hover:bg-light-surface-container-low/40"
                          >
                            <td className="px-3 py-2">
                              <span className="px-2 py-0.5 rounded-xs bg-amber-100 text-amber-950 border border-amber-300 font-label text-[11px]">
                                Register No pending
                              </span>
                            </td>
                            <td className="px-3 py-2 font-mono text-xs">
                              {stu.admissionNo || '—'}
                            </td>
                            <td className="px-3 py-2">
                              <button
                                type="button"
                                onClick={() =>
                                  navigate('student-details', { studentId: stu.studentId })
                                }
                                className="font-label text-label-md text-light-primary hover:underline text-left cursor-pointer"
                              >
                                {stu.fullName}
                              </button>
                              {stu.fatherName && (
                                <div className="text-[11px] text-light-on-surface-variant">
                                  S/o D/o {stu.fatherName}
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-2 text-xs">
                              <div>{stu.course}</div>
                              <div className="text-light-on-surface-variant font-mono">
                                {stu.batch}
                              </div>
                            </td>
                            <td className="px-3 py-2 font-mono text-xs">
                              {stu.aadhaarMasked || '—'}
                            </td>
                            <td className="px-3 py-2 text-xs">{stu.kindSummary}</td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums">
                              ₹{stu.feeDue.toLocaleString('en-IN')}
                            </td>
                            <td className="px-3 py-2 text-right font-mono font-semibold tabular-nums">
                              ₹{stu.feePaid.toLocaleString('en-IN')}
                            </td>
                            <td className="px-3 py-2 text-xs">
                              <span
                                className={`px-2 py-0.5 rounded-xs border font-label text-[11px] ${
                                  stu.overallStatus === 'Acknowledged' || stu.overallStatus === 'Paid'
                                    ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                    : 'bg-amber-50 text-amber-900 border-amber-300'
                                }`}
                              >
                                {stu.overallStatus}
                              </span>
                              {stu.acknowledgementNo && (
                                <div className="font-mono text-[11px] text-light-primary mt-0.5">
                                  {stu.acknowledgementNo}
                                </div>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      )}

      {hubSection === 'timetables' && (
        <>
          {/* Timetable Sub-Header */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div>
              <h2 className="text-lg font-bold text-[#14171c] tracking-tight">
                Timetable Schedules &amp; Result Turnaround
              </h2>
              <p className="text-sm text-[#576071] mt-0.5">
                Upload or revise timetables in place, auto-recognize fetched semester results, and compare turnaround days across every semester.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border border-[#d6dce6] bg-white p-0.5">
                <button
                  type="button"
                  onClick={() => setActiveTab('tracker')}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                    activeTab === 'tracker'
                      ? 'bg-[#00446a] text-white'
                      : 'text-[#576071] hover:text-[#14171c]'
                  }`}
                >
                  Exam Tracker ({examSchedules.length})
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('turnaround')}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                    activeTab === 'turnaround'
                      ? 'bg-[#00446a] text-white'
                      : 'text-[#576071] hover:text-[#14171c]'
                  }`}
                >
                  Semester Turnaround
                </button>
                {canManage && (
                  <button
                    type="button"
                    onClick={() => setActiveTab('upload')}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                      activeTab === 'upload'
                        ? 'bg-[#00446a] text-white'
                        : 'text-[#576071] hover:text-[#14171c]'
                    }`}
                  >
                    Upload / Revise
                  </button>
                )}
              </div>
              {canManage && (
                <button
                  type="button"
                  onClick={() => setShowManualForm((v) => !v)}
                  className="px-3.5 py-2 rounded-lg border border-[#d6dce6] bg-white text-xs font-semibold text-[#14171c] hover:bg-[#f4f6f9] flex items-center gap-1.5 cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[17px]">add</span>
                  Manual Entry
                </button>
              )}
            </div>
          </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-[#e3e7ee] rounded-xl p-4">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-[#576071]">
            Recorded Examinations
          </p>
          <p className="text-2xl font-bold text-[#14171c] tabular-nums mt-1">{kpis.total}</p>
          <p className="text-xs text-[#647084] mt-1 tabular-nums">
            {kpis.scheduledCount} upcoming · {kpis.revisedTotal} revised
          </p>
        </div>

        <div className="bg-white border border-[#e3e7ee] rounded-xl p-4">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-[#576071]">
            Results Declared
          </p>
          <p className="text-2xl font-bold text-[#0f6d40] tabular-nums mt-1">
            {kpis.declaredCount}
          </p>
          <p className="text-xs text-[#647084] mt-1">
            Auto-linked on fetch or entered manually
          </p>
        </div>

        <div className="bg-white border border-[#e3e7ee] rounded-xl p-4">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-[#576071]">
            Avg. Days to Publish
          </p>
          <p className="text-2xl font-bold text-[#00446a] tabular-nums mt-1">
            {kpis.avgDays !== null ? `${kpis.avgDays} days` : '—'}
          </p>
          <p className="text-xs text-[#647084] mt-1 tabular-nums">
            {kpis.minDays !== null && kpis.maxDays !== null
              ? `Range: ${kpis.minDays}–${kpis.maxDays} days`
              : 'Fetch results or enter date to calculate'}
          </p>
        </div>

        <div className="bg-white border border-[#e3e7ee] rounded-xl p-4">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-[#576071]">
            Awaiting Results
          </p>
          <p className="text-2xl font-bold text-[#b45309] tabular-nums mt-1">
            {kpis.awaitingCount}
          </p>
          <p className="text-xs text-[#647084] mt-1">
            Exams finished, watching for results
          </p>
        </div>
      </div>

      {/* Collapsible Manual Entry Form */}
      {showManualForm && canManage && (
        <form
          onSubmit={handleSaveManual}
          className="bg-white border border-[#d6dce6] rounded-xl p-5 space-y-4"
        >
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-bold text-[#14171c]">Add Examination Schedule Manually</h2>
              <p className="text-xs text-[#576071]">
                Record past or upcoming examination cycles directly. If a schedule for the same Course, Batch, and Semester already exists, it will be updated as the next revision.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowManualForm(false)}
              className="text-xs text-[#576071] hover:text-[#14171c] font-semibold cursor-pointer"
            >
              Close
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-[#576071] mb-1">Course *</label>
              <select
                value={manualForm.course}
                onChange={(e) => {
                  const nextCourse = e.target.value;
                  const nextOpts = existingBatchesByCourse[nextCourse] || [];
                  const nextMaxSem = totalSemestersForCourse(nextCourse);
                  setManualForm((prev) => ({
                    ...prev,
                    course: nextCourse,
                    batch: nextOpts[0] || defaultBatchForCourse(nextCourse),
                    semester: Math.min(prev.semester, nextMaxSem),
                  }));
                }}
                className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6] bg-white"
              >
                <option value="B.A. LL.B. (5-Year)">B.A. LL.B. (5-Year)</option>
                <option value="LL.B. (3-Year)">LL.B. (3-Year)</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                Appearing Batch *
              </label>
              <select
                value={manualForm.batch}
                onChange={(e) => setManualForm((p) => ({ ...p, batch: e.target.value }))}
                className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6] bg-white"
              >
                {manualCourseBatches.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                Semester *
              </label>
              <select
                value={manualForm.semester}
                onChange={(e) => setManualForm((p) => ({ ...p, semester: Number(e.target.value) }))}
                className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6] bg-white"
              >
                {Array.from({ length: manualMaxSem }, (_, i) => i + 1).map((sem) => (
                  <option key={sem} value={sem}>
                    Semester {ROMAN_SEM[sem]} ({sem})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                Exam Session
              </label>
              <input
                type="text"
                value={manualForm.examSession}
                onChange={(e) => setManualForm((p) => ({ ...p, examSession: e.target.value }))}
                placeholder="e.g. November 2026"
                className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6]"
              />
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                First Exam Date
              </label>
              <input
                type="date"
                value={manualForm.firstExamDate}
                onChange={(e) => setManualForm((p) => ({ ...p, firstExamDate: e.target.value }))}
                className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6]"
              />
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                Last Exam Date *
              </label>
              <input
                type="date"
                required
                value={manualForm.lastExamDate}
                onChange={(e) => setManualForm((p) => ({ ...p, lastExamDate: e.target.value }))}
                className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6]"
              />
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                Result Declaration Date
              </label>
              <input
                type="date"
                value={manualForm.resultDeclarationDate}
                onChange={(e) =>
                  setManualForm((p) => ({ ...p, resultDeclarationDate: e.target.value }))
                }
                className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6]"
              />
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-[#576071] mb-1">Notes</label>
              <input
                type="text"
                value={manualForm.notes}
                onChange={(e) => setManualForm((p) => ({ ...p, notes: e.target.value }))}
                placeholder="Optional remarks"
                className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6]"
              />
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowManualForm(false)}
              className="px-3.5 py-2 text-xs font-semibold text-[#576071] hover:text-[#14171c] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingManual}
              className="px-4 py-2 rounded-lg bg-[#00446a] text-white text-xs font-semibold hover:bg-[#003654] disabled:opacity-50 cursor-pointer"
            >
              {savingManual ? 'Saving…' : 'Save Examination Record'}
            </button>
          </div>
        </form>
      )}

      {/* TAB 1: UPLOAD & REVISE TIMETABLE */}
      {activeTab === 'upload' && canManage && (
        <div className="space-y-5">
          <div className="bg-white border border-[#e3e7ee] rounded-xl p-6">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div>
                <h2 className="text-base font-bold text-[#14171c]">
                  Upload New or Revised University Timetable (100% Offline)
                </h2>
                <p className="text-xs text-[#576071] mt-1 max-w-2xl">
                  Reads digital PDFs, scanned images (local OCR), Excel, and CSV sheets completely offline.
                  If the university publishes a revised timetable, just upload the new file here—the system automatically matches the existing schedule and updates it in place as the next revision without deleting history.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,.png,.jpg,.jpeg,.webp,.xlsx,.xls,.csv,.txt"
                  onChange={handleFileChange}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={parsing}
                  onClick={() => fileInputRef.current?.click()}
                  className="px-4 py-2.5 rounded-lg bg-[#00446a] text-white text-xs font-semibold hover:bg-[#003654] disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[18px]">upload_file</span>
                  {parsing ? 'Analyzing Offline…' : 'Choose Timetable File'}
                </button>
                <button
                  type="button"
                  disabled={parsing}
                  onClick={handleLoadSampleTimetable}
                  className="px-3.5 py-2.5 rounded-lg border border-[#d6dce6] bg-[#f8fafc] text-xs font-semibold text-[#14171c] hover:bg-[#eef2f7] disabled:opacity-50 cursor-pointer"
                >
                  Test with AKNU Sample PDF
                </button>
              </div>
            </div>

            {parseError && (
              <div className="mt-4 p-3 rounded-lg bg-[#fef2f2] border border-[#fecaca] text-xs text-[#991b1b]">
                {parseError}
              </div>
            )}
          </div>

          {/* Staging Review & Correction Editor */}
          {staging.length > 0 && (
            <div className="space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-[#f4f7fa] border border-[#d6dce6] rounded-xl px-4 py-3">
                <div className="text-xs text-[#14171c]">
                  <span className="font-bold">Review Detected Schedules:</span>{' '}
                  {parserMeta?.fileName} ({parserMeta?.pageCount} page
                  {parserMeta?.pageCount === 1 ? '' : 's'}, parsed via{' '}
                  <span className="font-semibold">{parserMeta?.parserUsed}</span>). Verify batch,
                  semester, and last exam date before saving.
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setStaging([]);
                      setParserMeta(null);
                      setSourceFileArchive(null);
                      setRevisingTargetExam(null);
                    }}
                    className="px-3 py-1.5 text-xs font-semibold text-[#576071] hover:text-[#14171c] cursor-pointer"
                  >
                    Discard
                  </button>
                  <button
                    type="button"
                    disabled={savingStaged}
                    onClick={handleSaveStaged}
                    className="px-4 py-2 rounded-lg bg-[#0f6d40] text-white text-xs font-semibold hover:bg-[#0b5632] disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[16px]">check_circle</span>
                    {savingStaged
                      ? 'Saving…'
                      : `Save ${staging.filter((s) => s.selected).length} Selected Schedule(s)`}
                  </button>
                </div>
              </div>

              {staging.map((cand) => {
                const courseBatches = cand.course
                  ? existingBatchesByCourse[cand.course] || []
                  : [];
                const maxSem = cand.course ? totalSemestersForCourse(cand.course) : 10;
                const previewDays =
                  cand.lastExamDate && cand.resultDeclarationDate
                    ? computeDaysBetween(cand.lastExamDate, cand.resultDeclarationDate)
                    : null;

                return (
                  <div
                    key={cand.key}
                    className="bg-white border border-[#d6dce6] rounded-xl overflow-hidden"
                  >
                    <div className="px-5 py-3.5 bg-[#f8fafc] border-b border-[#e3e7ee] flex flex-wrap items-center justify-between gap-3">
                      <label className="flex items-center gap-2.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={cand.selected}
                          onChange={(e) =>
                            updateStagingItem(cand.key, { selected: e.target.checked })
                          }
                          className="h-4 w-4 rounded border-[#cbd5e1] text-[#00446a]"
                        />
                        <span className="text-sm font-bold text-[#14171c]">
                          Page {cand.pageNumber}: {cand.title || 'Detected Timetable'}
                        </span>
                      </label>
                      <div className="flex items-center gap-3 text-xs">
                        {cand.matchedStudentCount > 0 && (
                          <span className="font-semibold text-[#0f6d40] tabular-nums">
                            {cand.matchedStudentCount} enrolled student
                            {cand.matchedStudentCount === 1 ? '' : 's'} in batch
                          </span>
                        )}
                        <span className="text-[#576071] tabular-nums">
                          {cand.papers.length} paper{cand.papers.length === 1 ? '' : 's'} detected
                        </span>
                      </div>
                    </div>

                    <div className="p-5 space-y-4">
                      {/* Existing Schedule Match -> In-Place Revision Banner */}
                      {cand.existingExamId && (
                        <div className="p-3.5 rounded-lg bg-[#eff6ff] border border-[#bfdbfe] text-xs text-[#1e3a8a] space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="font-semibold">
                              Matches Existing Timetable (Rev {cand.existingRevisionNumber || 1} · Previous Last Exam:{' '}
                              <span className="tabular-nums">
                                {formatDisplayDate(cand.existingLastExamDate || '')}
                              </span>
                              )
                            </p>
                            <label className="inline-flex items-center gap-1.5 font-semibold cursor-pointer">
                              <input
                                type="checkbox"
                                checked={cand.replaceExisting}
                                onChange={(e) =>
                                  updateStagingItem(cand.key, { replaceExisting: e.target.checked })
                                }
                                className="h-3.5 w-3.5 rounded border-[#93c5fd] text-[#00446a]"
                              />
                              Update in place to Rev {(cand.existingRevisionNumber || 1) + 1} (keeps history)
                            </label>
                          </div>
                          {cand.replaceExisting && (
                            <input
                              type="text"
                              value={cand.revisionNote}
                              onChange={(e) =>
                                updateStagingItem(cand.key, { revisionNote: e.target.value })
                              }
                              placeholder="Optional revision note (e.g., Revised dates notified by AKNU)"
                              className="w-full px-3 py-1.5 text-xs rounded border border-[#bfdbfe] bg-white text-[#14171c]"
                            />
                          )}
                        </div>
                      )}

                      {cand.warnings.length > 0 && (
                        <div className="p-3 rounded-lg bg-[#fffbeb] border border-[#fde68a] text-xs text-[#92400e] space-y-1">
                          <p className="font-semibold">Administrator Review Recommended:</p>
                          <ul className="list-disc pl-4 space-y-0.5">
                            {cand.warnings.map((w, i) => (
                              <li key={i}>{w}</li>
                            ))}
                          </ul>
                        </div>
                      )}

                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                        <div>
                          <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                            Course *
                          </label>
                          <select
                            value={cand.course}
                            onChange={(e) =>
                              updateStagingItem(cand.key, { course: e.target.value })
                            }
                            className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6] bg-white"
                          >
                            <option value="">-- Select Course --</option>
                            <option value="B.A. LL.B. (5-Year)">B.A. LL.B. (5-Year)</option>
                            <option value="LL.B. (3-Year)">LL.B. (3-Year)</option>
                          </select>
                        </div>

                        <div>
                          <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                            Appearing Batch *
                          </label>
                          <select
                            value={cand.batch}
                            disabled={!cand.course}
                            onChange={(e) =>
                              updateStagingItem(cand.key, { batch: e.target.value })
                            }
                            className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6] bg-white disabled:bg-[#f4f6f9]"
                          >
                            <option value="">-- Select Batch --</option>
                            {cand.batch &&
                              cand.course &&
                              isBatchValidForCourse(cand.batch, cand.course) &&
                              !courseBatches.includes(cand.batch) && (
                                <option value={cand.batch}>{cand.batch}</option>
                              )}
                            {courseBatches.map((b) => (
                              <option key={b} value={b}>
                                {b}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                            Semester *
                          </label>
                          <select
                            value={cand.semester}
                            onChange={(e) =>
                              updateStagingItem(cand.key, {
                                semester: e.target.value ? Number(e.target.value) : '',
                              })
                            }
                            className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6] bg-white"
                          >
                            <option value="">-- Select Semester --</option>
                            {Array.from({ length: maxSem }, (_, i) => i + 1).map((sem) => (
                              <option key={sem} value={sem}>
                                Semester {ROMAN_SEM[sem]} ({sem})
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                            Exam Session
                          </label>
                          <input
                            type="text"
                            value={cand.examSession}
                            onChange={(e) =>
                              updateStagingItem(cand.key, { examSession: e.target.value })
                            }
                            placeholder="e.g. November 2026"
                            className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6]"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                            First Exam Date
                          </label>
                          <input
                            type="date"
                            value={cand.firstExamDate}
                            onChange={(e) =>
                              updateStagingItem(cand.key, { firstExamDate: e.target.value })
                            }
                            className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6]"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                            Last Exam Date *
                          </label>
                          <input
                            type="date"
                            value={cand.lastExamDate}
                            onChange={(e) =>
                              updateStagingItem(cand.key, { lastExamDate: e.target.value })
                            }
                            className="w-full px-3 py-2 text-xs rounded-lg border border-[#00446a] bg-[#f8fbff] font-semibold"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                            Result Declaration Date (optional)
                          </label>
                          <input
                            type="date"
                            value={cand.resultDeclarationDate}
                            onChange={(e) =>
                              updateStagingItem(cand.key, {
                                resultDeclarationDate: e.target.value,
                              })
                            }
                            className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6]"
                          />
                          {previewDays !== null && (
                            <p
                              className={`text-[11px] mt-1 font-semibold tabular-nums ${
                                previewDays < 0 ? 'text-[#b91c1c]' : 'text-[#0f6d40]'
                              }`}
                            >
                              {previewDays < 0
                                ? 'Result date is before last exam'
                                : `${previewDays} days after last exam`}
                            </p>
                          )}
                        </div>

                        <div>
                          <label className="block text-[11px] font-semibold text-[#576071] mb-1">
                            Exam Time / Regulation
                          </label>
                          <input
                            type="text"
                            value={cand.examTime}
                            onChange={(e) =>
                              updateStagingItem(cand.key, { examTime: e.target.value })
                            }
                            placeholder="e.g. 9.00 AM – 12 NOON"
                            className="w-full px-3 py-2 text-xs rounded-lg border border-[#d6dce6]"
                          />
                        </div>
                      </div>

                      {/* Detected Papers Editable Table */}
                      <div>
                        <div className="flex items-center justify-between mb-2">
                          <h3 className="text-xs font-bold uppercase tracking-wider text-[#576071]">
                            Extracted Examination Schedule ({cand.papers.length} papers)
                          </h3>
                          <button
                            type="button"
                            onClick={() => addStagingPaper(cand.key)}
                            className="text-xs font-semibold text-[#00446a] hover:underline cursor-pointer"
                          >
                            + Add Paper Date
                          </button>
                        </div>
                        <div className="overflow-x-auto border border-[#e3e7ee] rounded-lg">
                          <table className="w-full text-xs">
                            <thead className="bg-[#f8fafc] text-[#576071] border-b border-[#e3e7ee]">
                              <tr>
                                <th className="py-2 px-3 text-left font-semibold w-12">#</th>
                                <th className="py-2 px-3 text-left font-semibold w-36">Exam Date</th>
                                <th className="py-2 px-3 text-left font-semibold w-36">Paper Code</th>
                                <th className="py-2 px-3 text-left font-semibold">Subject</th>
                                <th className="py-2 px-3 text-right font-semibold w-20">Marks</th>
                                <th className="py-2 px-2 w-10" />
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-[#eef1f6]">
                              {cand.papers.map((paper, idx) => (
                                <tr key={idx}>
                                  <td className="py-1.5 px-3 tabular-nums text-[#576071]">
                                    {paper.sNo || idx + 1}
                                  </td>
                                  <td className="py-1.5 px-3">
                                    <input
                                      type="date"
                                      value={paper.examDate}
                                      onChange={(e) =>
                                        updateStagingPaper(cand.key, idx, {
                                          examDate: e.target.value,
                                        })
                                      }
                                      className="w-full px-2 py-1 text-xs rounded border border-[#d6dce6]"
                                    />
                                  </td>
                                  <td className="py-1.5 px-3">
                                    <input
                                      type="text"
                                      value={paper.paperCode}
                                      onChange={(e) =>
                                        updateStagingPaper(cand.key, idx, {
                                          paperCode: e.target.value,
                                        })
                                      }
                                      className="w-full px-2 py-1 text-xs rounded border border-[#d6dce6]"
                                    />
                                  </td>
                                  <td className="py-1.5 px-3">
                                    <input
                                      type="text"
                                      value={paper.subject}
                                      onChange={(e) =>
                                        updateStagingPaper(cand.key, idx, {
                                          subject: e.target.value,
                                        })
                                      }
                                      className="w-full px-2 py-1 text-xs rounded border border-[#d6dce6]"
                                    />
                                  </td>
                                  <td className="py-1.5 px-3 text-right">
                                    <input
                                      type="number"
                                      value={paper.maxMarks}
                                      onChange={(e) =>
                                        updateStagingPaper(cand.key, idx, {
                                          maxMarks: Number(e.target.value) || 0,
                                        })
                                      }
                                      className="w-16 px-2 py-1 text-xs text-right tabular-nums rounded border border-[#d6dce6]"
                                    />
                                  </td>
                                  <td className="py-1.5 px-2 text-right">
                                    <button
                                      type="button"
                                      onClick={() => removeStagingPaper(cand.key, idx)}
                                      className="text-[#94a3b8] hover:text-[#b91c1c] cursor-pointer"
                                      title="Remove row"
                                    >
                                      <span className="material-symbols-outlined text-[16px]">
                                        close
                                      </span>
                                    </button>
                                  </td>
                                </tr>
                              ))}
                              {cand.papers.length === 0 && (
                                <tr>
                                  <td colSpan={6} className="py-4 text-center text-[#647084]">
                                    No paper rows yet. You can save with just the Last Exam Date or add paper dates above.
                                  </td>
                                </tr>
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: SEMESTER TURNAROUND (WHICH SEMESTER TOOK HOW MANY DAYS TO PUBLISH RESULTS) */}
      {activeTab === 'turnaround' && (
        <div className="space-y-5">
          {/* Filters Bar */}
          <div className="bg-white border border-[#e3e7ee] rounded-xl px-5 py-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-[#14171c]">
                Semester-Wise Result Publication Days
              </h2>
              <p className="text-xs text-[#576071] mt-0.5">
                Compare exactly how many days each semester took from its Last Examination Date to Result Declaration.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={courseFilter}
                onChange={(e) => {
                  const next = e.target.value;
                  const nextBatch =
                    next !== 'ALL' &&
                    batchFilter !== 'ALL' &&
                    !isBatchValidForCourse(batchFilter, next)
                      ? 'ALL'
                      : batchFilter;
                  commitTimetableQuery({
                    course: next !== 'ALL' ? next : undefined,
                    batch: nextBatch !== 'ALL' ? nextBatch : undefined,
                  });
                }}
                className="px-3 py-1.5 text-xs rounded-lg border border-[#d6dce6] bg-white"
              >
                <option value="ALL">All Courses</option>
                <option value="B.A. LL.B. (5-Year)">B.A. LL.B. (5-Year)</option>
                <option value="LL.B. (3-Year)">LL.B. (3-Year)</option>
              </select>

              <select
                value={batchFilter}
                onChange={(e) =>
                  commitTimetableQuery({
                    batch: e.target.value !== 'ALL' ? e.target.value : undefined,
                  })
                }
                className="px-3 py-1.5 text-xs rounded-lg border border-[#d6dce6] bg-white"
              >
                <option value="ALL">All Batches</option>
                {filterBatchOptions.map((b) => (
                  <option key={b} value={b}>
                    Batch {b}
                  </option>
                ))}
              </select>

              <select
                value={turnaroundSort}
                onChange={(e) =>
                  commitTimetableQuery({
                    tsort: e.target.value !== 'semester' ? e.target.value : undefined,
                  })
                }
                className="px-3 py-1.5 text-xs rounded-lg border border-[#d6dce6] bg-white"
              >
                <option value="semester">Order by Semester (I → X)</option>
                <option value="slowest">Longest Turnaround First</option>
                <option value="fastest">Fastest Turnaround First</option>
                <option value="recent">Most Recent Exams First</option>
              </select>

              {(courseFilter !== 'ALL' ||
                batchFilter !== 'ALL' ||
                turnaroundSort !== 'semester') && (
                <button
                  type="button"
                  onClick={() =>
                    resetRouteFilters('exams/timetables', { tab: 'turnaround' })
                  }
                  className="px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-[#d6dce6] text-[#00446a] hover:bg-[#f4f6f9] cursor-pointer"
                >
                  Reset filters
                </button>
              )}
            </div>
          </div>

          {/* Semester Summary Cards */}
          {semesterTurnaroundSummary.semCards.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
              {semesterTurnaroundSummary.semCards.map((sc) => (
                <div
                  key={sc.semester}
                  className="bg-white border border-[#e3e7ee] rounded-xl p-4"
                >
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-[#576071]">
                    Semester {ROMAN_SEM[sc.semester] || sc.semester}
                  </p>
                  <p className="text-xl font-bold text-[#00446a] tabular-nums mt-1">
                    {sc.avgDays !== null
                      ? `${sc.avgDays} ${sc.avgDays === 1 ? 'day' : 'days'}`
                      : sc.maxWaiting !== null
                        ? `${sc.maxWaiting}d waiting`
                        : 'Scheduled'}
                  </p>
                  <p className="text-[11px] text-[#647084] mt-1 tabular-nums">
                    {sc.declaredCycles > 0
                      ? sc.minDays !== sc.maxDays
                        ? `Avg (${sc.minDays}–${sc.maxDays}d · ${sc.declaredCycles} cycle${sc.declaredCycles === 1 ? '' : 's'})`
                        : `${sc.declaredCycles} declared cycle${sc.declaredCycles === 1 ? '' : 's'}`
                      : `${sc.totalCycles} timetable${sc.totalCycles === 1 ? '' : 's'} tracked`}
                  </p>
                </div>
              ))}
            </div>
          )}

          {/* Visual Bar Comparison Table */}
          <div className="bg-white border border-[#e3e7ee] rounded-xl overflow-hidden">
            {semesterTurnaroundSummary.rows.length === 0 ? (
              <div className="py-12 px-6 text-center text-sm text-[#576071]">
                No examination schedules recorded for this filter yet.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-[#f8fafc] text-[#576071] border-b border-[#e3e7ee]">
                    <tr>
                      <th className="py-2.5 px-4 text-left font-semibold">Semester & Session</th>
                      <th className="py-2.5 px-3 text-left font-semibold">Course & Batch</th>
                      <th className="py-2.5 px-3 text-left font-semibold">Last Exam → Result Date</th>
                      <th className="py-2.5 px-3 text-left font-semibold w-56">Turnaround Visual</th>
                      <th className="py-2.5 px-4 text-right font-semibold">Days to Publish</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#eef1f6]">
                    {semesterTurnaroundSummary.rows.map((exam) => {
                      const elapsed = diffDaysFromToday(exam.lastExamDate);
                      const effectiveDays =
                        exam.daysToResult !== null
                          ? exam.daysToResult
                          : elapsed !== null && elapsed >= 0
                            ? elapsed
                            : null;
                      const barPct =
                        effectiveDays !== null
                          ? Math.max(
                              4,
                              Math.min(
                                100,
                                Math.round(
                                  (effectiveDays / semesterTurnaroundSummary.maxBarDays) * 100,
                                ),
                              ),
                            )
                          : 0;
                      const barColor =
                        exam.daysToResult === null
                          ? 'bg-[#d97706]'
                          : exam.daysToResult <= 35
                            ? 'bg-[#0f6d40]'
                            : exam.daysToResult <= 60
                              ? 'bg-[#00446a]'
                              : 'bg-[#b45309]';

                      return (
                        <tr key={exam.id} className="hover:bg-[#f9fbfd]">
                          <td className="py-3 px-4">
                            <p className="font-semibold text-[#14171c]">
                              Semester {ROMAN_SEM[exam.semester] || exam.semester}
                              {(exam.revisionNumber || 1) > 1 && (
                                <span className="ml-1.5 text-[11px] font-medium text-[#00446a]">
                                  · Rev {exam.revisionNumber}
                                </span>
                              )}
                            </p>
                            <p className="text-[11px] text-[#576071]">
                              {exam.examSession || 'Session —'}
                            </p>
                          </td>
                          <td className="py-3 px-3">
                            <p className="font-medium text-[#14171c]">{exam.course}</p>
                            <p className="text-[11px] text-[#576071] tabular-nums">
                              Batch {exam.batch}
                            </p>
                          </td>
                          <td className="py-3 px-3 tabular-nums text-[#14171c]">
                            <span>{formatDisplayDate(exam.lastExamDate)}</span>
                            <span className="text-[#94a3b8] mx-1.5">→</span>
                            <span
                              className={
                                exam.resultDeclarationDate ? 'font-semibold' : 'text-[#647084]'
                              }
                            >
                              {exam.resultDeclarationDate
                                ? formatDisplayDate(exam.resultDeclarationDate)
                                : 'Pending'}
                            </span>
                            {exam.resultDateSource === 'auto-detected' && (
                              <p className="text-[10px] text-[#00446a] mt-0.5">
                                Auto-detected from fetched results
                              </p>
                            )}
                          </td>
                          <td className="py-3 px-3">
                            {effectiveDays !== null ? (
                              <div className="h-2 w-full rounded-full bg-[#eef1f6] overflow-hidden">
                                <div
                                  className={`h-full rounded-full ${barColor}`}
                                  style={{ width: `${barPct}%` }}
                                />
                              </div>
                            ) : (
                              <span className="text-[11px] text-[#647084]">Upcoming exam</span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-right tabular-nums">
                            {exam.daysToResult !== null ? (
                              <span className="font-bold text-[#0f6d40]">
                                {exam.daysToResult} {exam.daysToResult === 1 ? 'day' : 'days'}
                              </span>
                            ) : elapsed !== null && elapsed >= 0 ? (
                              <span className="font-semibold text-[#b45309]">
                                {elapsed}d waiting
                              </span>
                            ) : (
                              <span className="text-[#647084]">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: EXAMINATION TRACKER & HISTORY */}
      {activeTab === 'tracker' && (
        <div className="bg-white border border-[#e3e7ee] rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-[#e3e7ee] flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-[#14171c]">
                Batch-Wise Examination & Result Turnaround Register
              </h2>
              <p className="text-xs text-[#576071] mt-0.5">
                Fetching results automatically updates matching timetables. Click Revise on any row to upload a revised timetable in place without deleting it.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canSyncResults && examSchedules.length > 0 && (
                <button
                  type="button"
                  disabled={syncingResults}
                  onClick={handleSyncFromResults}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-[#00446a] text-[#00446a] bg-[#f8fbff] hover:bg-[#eff6ff] disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
                  title="Scan stored semester results and automatically fill pending result declaration dates"
                >
                  <span className="material-symbols-outlined text-[15px]">sync</span>
                  {syncingResults ? 'Checking…' : 'Check Fetched Results'}
                </button>
              )}

              <select
                value={courseFilter}
                onChange={(e) => {
                  const next = e.target.value;
                  const nextBatch =
                    next !== 'ALL' &&
                    batchFilter !== 'ALL' &&
                    !isBatchValidForCourse(batchFilter, next)
                      ? 'ALL'
                      : batchFilter;
                  commitTimetableQuery({
                    course: next !== 'ALL' ? next : undefined,
                    batch: nextBatch !== 'ALL' ? nextBatch : undefined,
                  });
                }}
                className="px-3 py-1.5 text-xs rounded-lg border border-[#d6dce6] bg-white"
              >
                <option value="ALL">All Courses</option>
                <option value="B.A. LL.B. (5-Year)">B.A. LL.B. (5-Year)</option>
                <option value="LL.B. (3-Year)">LL.B. (3-Year)</option>
              </select>

              <select
                value={batchFilter}
                onChange={(e) =>
                  commitTimetableQuery({
                    batch: e.target.value !== 'ALL' ? e.target.value : undefined,
                  })
                }
                className="px-3 py-1.5 text-xs rounded-lg border border-[#d6dce6] bg-white"
              >
                <option value="ALL">All Batches</option>
                {filterBatchOptions.map((b) => (
                  <option key={b} value={b}>
                    Batch {b}
                  </option>
                ))}
              </select>

              <select
                value={statusFilter}
                onChange={(e) =>
                  commitTimetableQuery({
                    status: e.target.value !== 'ALL' ? e.target.value : undefined,
                  })
                }
                className="px-3 py-1.5 text-xs rounded-lg border border-[#d6dce6] bg-white"
              >
                <option value="ALL">All Statuses</option>
                <option value="Scheduled">Scheduled</option>
                <option value="Completed">Awaiting Results</option>
                <option value="Results Declared">Results Declared</option>
              </select>

              {(courseFilter !== 'ALL' || batchFilter !== 'ALL' || statusFilter !== 'ALL') && (
                <button
                  type="button"
                  onClick={() => resetRouteFilters('exams/timetables')}
                  className="px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-[#d6dce6] text-[#00446a] hover:bg-[#f4f6f9] cursor-pointer"
                >
                  Reset filters
                </button>
              )}
            </div>
          </div>

          {filteredExams.length === 0 ? (
            <div className="py-12 px-6 text-center">
              <span className="material-symbols-outlined text-[40px] text-[#94a3b8]">
                event_note
              </span>
              <p className="text-sm font-semibold text-[#14171c] mt-2">
                No examination schedules recorded yet
              </p>
              <p className="text-xs text-[#576071] mt-1 max-w-md mx-auto">
                Upload a university timetable PDF, scan, or spreadsheet to automatically detect exam dates,
                appearing batches, and track result declaration turnaround times.
              </p>
              {canManage && (
                <button
                  type="button"
                  onClick={() => setActiveTab('upload')}
                  className="mt-4 px-4 py-2 rounded-lg bg-[#00446a] text-white text-xs font-semibold hover:bg-[#003654] cursor-pointer"
                >
                  Upload Examination Timetable
                </button>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-[#f8fafc] text-[#576071] border-b border-[#e3e7ee]">
                  <tr>
                    <th className="py-2.5 px-4 text-left font-semibold">Course & Batch</th>
                    <th className="py-2.5 px-3 text-left font-semibold">Semester & Revision</th>
                    <th className="py-2.5 px-3 text-left font-semibold">Results in DB</th>
                    <th className="py-2.5 px-3 text-left font-semibold">Last Exam Date</th>
                    <th className="py-2.5 px-3 text-left font-semibold">Result Declaration Date</th>
                    <th className="py-2.5 px-3 text-right font-semibold">Exam → Result</th>
                    <th className="py-2.5 px-3 text-left font-semibold">Status</th>
                    <th className="py-2.5 px-4 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#eef1f6]">
                  {filteredExams.map((exam) => {
                    const draft =
                      resultDateDrafts[exam.id] !== undefined
                        ? resultDateDrafts[exam.id]
                        : exam.resultDeclarationDate;
                    const isDirty = draft !== exam.resultDeclarationDate;
                    const elapsedSinceLast = diffDaysFromToday(exam.lastExamDate);
                    const isExpanded = expandedExamId === exam.id;
                    const cov = resultCoverageMap.getCoverage(
                      exam.course,
                      exam.batch,
                      exam.semester,
                    );
                    const revNum = exam.revisionNumber || 1;
                    const hasHistory = Array.isArray(exam.revisionHistory) && exam.revisionHistory.length > 0;

                    return (
                      <React.Fragment key={exam.id}>
                        <tr data-nav-row-id={exam.id} className="hover:bg-[#f9fbfd]">
                          <td className="py-3 px-4">
                            <p className="font-semibold text-[#14171c]">{exam.course}</p>
                            <p className="text-[11px] text-[#576071] tabular-nums">
                              Batch {exam.batch}
                              {exam.academicYear ? ` · AY ${exam.academicYear}` : ''}
                            </p>
                          </td>
                          <td className="py-3 px-3">
                            <p className="font-semibold text-[#14171c]">
                              Semester {ROMAN_SEM[exam.semester] || exam.semester}
                              {revNum > 1 && (
                                <span className="ml-1.5 text-[11px] font-semibold text-[#00446a]">
                                  · Rev {revNum}
                                </span>
                              )}
                            </p>
                            <p className="text-[11px] text-[#576071]">
                              {exam.examSession || 'Session —'}
                              {exam.papers.length > 0 ? ` · ${exam.papers.length} papers` : ''}
                            </p>
                          </td>
                          <td className="py-3 px-3 tabular-nums">
                            {cov.fetched > 0 ? (
                              <div>
                                <p className="font-semibold text-[#0f6d40]">
                                  {cov.fetched}
                                  {cov.total > 0 ? ` / ${cov.total}` : ''} fetched
                                </p>
                                <p className="text-[10px] text-[#647084]">Archived locally</p>
                              </div>
                            ) : (
                              <span className="text-[#647084]">
                                0{cov.total > 0 ? ` / ${cov.total}` : ''} fetched
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-3 tabular-nums">
                            <p className="font-semibold text-[#14171c]">
                              {formatDisplayDate(exam.lastExamDate)}
                            </p>
                            {exam.firstExamDate && exam.firstExamDate !== exam.lastExamDate && (
                              <p className="text-[11px] text-[#647084]">
                                Started {formatDisplayDate(exam.firstExamDate)}
                              </p>
                            )}
                          </td>
                          <td className="py-3 px-3">
                            {canEdit ? (
                              <div>
                                <div className="flex items-center gap-1.5">
                                  <input
                                    type="date"
                                    value={draft}
                                    min={exam.lastExamDate || undefined}
                                    onChange={(e) =>
                                      setResultDateDrafts((prev) => ({
                                        ...prev,
                                        [exam.id]: e.target.value,
                                      }))
                                    }
                                    className="px-2 py-1 text-xs rounded border border-[#d6dce6] bg-white tabular-nums"
                                  />
                                  {isDirty && (
                                    <button
                                      type="button"
                                      disabled={savingExamId === exam.id}
                                      onClick={() => handleSaveResultDate(exam)}
                                      className="px-2.5 py-1 rounded bg-[#00446a] text-white text-[11px] font-semibold hover:bg-[#003654] disabled:opacity-50 cursor-pointer"
                                    >
                                      {savingExamId === exam.id ? '…' : 'Save'}
                                    </button>
                                  )}
                                </div>
                                {exam.resultDateSource === 'auto-detected' && !isDirty && (
                                  <p className="text-[10px] text-[#00446a] mt-1">
                                    Auto-detected on fetch — edit if published earlier
                                  </p>
                                )}
                              </div>
                            ) : (
                              <div>
                                <span className="tabular-nums text-[#14171c]">
                                  {formatDisplayDate(exam.resultDeclarationDate)}
                                </span>
                                {exam.resultDateSource === 'auto-detected' && (
                                  <p className="text-[10px] text-[#00446a]">Auto-detected</p>
                                )}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-3 text-right tabular-nums">
                            {exam.daysToResult !== null ? (
                              <span className="font-bold text-[#0f6d40]">
                                {exam.daysToResult} {exam.daysToResult === 1 ? 'day' : 'days'}
                              </span>
                            ) : elapsedSinceLast !== null && elapsedSinceLast >= 0 ? (
                              <span className="font-semibold text-[#b45309]">
                                Waiting · {elapsedSinceLast}d
                              </span>
                            ) : elapsedSinceLast !== null ? (
                              <span className="text-[#576071]">
                                In {Math.abs(elapsedSinceLast)}d
                              </span>
                            ) : (
                              <span className="text-[#94a3b8]">—</span>
                            )}
                          </td>
                          <td className="py-3 px-3">
                            <span
                              className={`inline-flex items-center gap-1.5 text-[11px] font-semibold ${
                                exam.status === 'Results Declared'
                                  ? 'text-[#0f6d40]'
                                  : exam.status === 'Completed'
                                    ? 'text-[#b45309]'
                                    : 'text-[#00446a]'
                              }`}
                            >
                              <span
                                className={`h-1.5 w-1.5 rounded-full ${
                                  exam.status === 'Results Declared'
                                    ? 'bg-[#0f6d40]'
                                    : exam.status === 'Completed'
                                      ? 'bg-[#b45309]'
                                      : 'bg-[#00446a]'
                                }`}
                              />
                              {exam.status === 'Completed' ? 'Awaiting Results' : exam.status}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-2.5">
                              {(exam.papers.length > 0 || hasHistory) && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    commitTimetableQuery({
                                      expId: isExpanded ? undefined : exam.id,
                                    })
                                  }
                                  className="text-[#00446a] hover:underline font-semibold cursor-pointer"
                                >
                                  {isExpanded ? 'Hide' : 'Details'}
                                </button>
                              )}
                              {canManage && (
                                <button
                                  type="button"
                                  onClick={() => triggerReviseUpload(exam)}
                                  className="text-[#0f6d40] hover:underline font-semibold cursor-pointer"
                                  title="Upload a revised university timetable to update this schedule in place"
                                >
                                  Revise
                                </button>
                              )}
                              {exam.hasFileCopy && (
                                <button
                                  type="button"
                                  onClick={() => handleViewTimetableFile(exam.id)}
                                  className="text-[#475569] hover:text-[#14171c] font-semibold cursor-pointer"
                                  title="View original timetable copy"
                                >
                                  File
                                </button>
                              )}
                              {canDelete && (
                                <button
                                  type="button"
                                  onClick={() => deleteExamSchedule(exam.id)}
                                  className="text-[#94a3b8] hover:text-[#b91c1c] cursor-pointer"
                                  title="Delete schedule"
                                >
                                  <span className="material-symbols-outlined text-[16px] align-middle">
                                    delete
                                  </span>
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr className="bg-[#f8fafc]">
                            <td colSpan={8} className="px-6 py-4 space-y-4">
                              <div className="flex flex-wrap items-center gap-4 text-[11px] text-[#576071]">
                                {exam.examTime && <span>Time: {exam.examTime}</span>}
                                {exam.regulationWef && <span>Regulation: {exam.regulationWef}</span>}
                                {exam.timetableDate && (
                                  <span>Notice Date: {formatDisplayDate(exam.timetableDate)}</span>
                                )}
                                {exam.sourceFileName && <span>Source: {exam.sourceFileName}</span>}
                                <span>Current Version: Rev {revNum}</span>
                              </div>

                              {exam.papers.length > 0 && (
                                <div className="overflow-x-auto border border-[#e3e7ee] rounded-lg bg-white">
                                  <table className="w-full text-xs">
                                    <thead className="bg-[#f4f6f9] text-[#576071]">
                                      <tr>
                                        <th className="py-2 px-3 text-left w-12">#</th>
                                        <th className="py-2 px-3 text-left w-36">Date</th>
                                        <th className="py-2 px-3 text-left w-40">Paper Code</th>
                                        <th className="py-2 px-3 text-left">Subject</th>
                                        <th className="py-2 px-3 text-right w-20">Max Marks</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-[#eef1f6]">
                                      {exam.papers.map((p, idx) => (
                                        <tr key={idx}>
                                          <td className="py-2 px-3 tabular-nums">{p.sNo}</td>
                                          <td className="py-2 px-3 tabular-nums">
                                            {formatDisplayDate(p.examDate)}
                                            {p.day ? ` (${p.day.slice(0, 3)})` : ''}
                                          </td>
                                          <td className="py-2 px-3 font-mono text-[11px]">
                                            {p.paperCode || '—'}
                                          </td>
                                          <td className="py-2 px-3 text-[#14171c]">{p.subject}</td>
                                          <td className="py-2 px-3 text-right tabular-nums">
                                            {p.maxMarks}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}

                              {hasHistory && (
                                <div className="border border-[#e3e7ee] rounded-lg bg-white p-3.5">
                                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-[#576071] mb-2">
                                    Timetable Revision History
                                  </h3>
                                  <ul className="divide-y divide-[#eef1f6] text-xs">
                                    {exam.revisionHistory!.map((rev, i) => (
                                      <li key={i} className="py-2 flex flex-wrap items-center justify-between gap-2">
                                        <div>
                                          <span className="font-semibold text-[#14171c]">
                                            Rev {rev.revisionNumber}
                                          </span>
                                          <span className="text-[#576071]">
                                            {' · '}Last exam was{' '}
                                            <span className="tabular-nums font-medium text-[#14171c]">
                                              {formatDisplayDate(rev.previousLastExamDate)}
                                            </span>
                                            {rev.previousSourceFileName
                                              ? ` · ${rev.previousSourceFileName}`
                                              : ''}
                                          </span>
                                          {rev.note && (
                                            <p className="text-[11px] text-[#647084] mt-0.5">
                                              {rev.note}
                                            </p>
                                          )}
                                        </div>
                                        <span className="text-[11px] text-[#647084] tabular-nums">
                                          Replaced by {rev.replacedBy} on{' '}
                                          {formatDisplayDate(rev.replacedAt.slice(0, 10))}
                                        </span>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
        </>
      )}

      {/* Original Timetable Document Viewer Modal */}
      {previewDoc && (
        <div
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
          onClick={closePreviewDoc}
        >
          <div
            className="bg-white rounded-xl w-full max-w-4xl h-[85vh] flex flex-col overflow-hidden border border-[#d6dce6]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-[#e3e7ee] flex items-center justify-between">
              <p className="text-sm font-bold text-[#14171c] truncate">{previewDoc.fileName}</p>
              <div className="flex items-center gap-3">
                <a
                  href={previewDoc.url}
                  download={previewDoc.fileName}
                  className="text-xs font-semibold text-[#00446a] hover:underline"
                >
                  Download
                </a>
                <button
                  type="button"
                  onClick={closePreviewDoc}
                  className="text-xs font-semibold text-[#576071] hover:text-[#14171c] cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
            <div className="flex-1 bg-[#f4f6f9] overflow-auto flex items-center justify-center">
              {previewDoc.mimeType.startsWith('image/') ? (
                <img
                  src={previewDoc.url}
                  alt={previewDoc.fileName}
                  className="max-w-full max-h-full object-contain"
                />
              ) : (
                <iframe
                  src={previewDoc.url}
                  title={previewDoc.fileName}
                  className="w-full h-full border-0"
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
