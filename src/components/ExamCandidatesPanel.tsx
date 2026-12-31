import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRecords } from '../context/RecordsContext';
import { useRouteRestoration } from '../hooks/useRouteRestoration';
import {
  loadOpenGroupsFromSession,
  parseEnumParam,
  parseSemPagesParam,
  saveOpenGroupsToSession,
  serializeSemPagesParam,
} from '../utils/navigationState';
import type {
  CandidateComponentAttentionFilter,
  CandidateStatusFilterOption,
  CombinedExamCandidate,
  CrossTypeSurplusSuggestion,
  ExamAcknowledgementRecord,
  ExamCandidateItem,
  ExamNotificationCandidatesResponse,
  NotificationProgrammeKey,
  PaymentCleanupReport,
  ReconcilePreviewResult,
} from '../types/academic';
import {
  computeSupplementaryFeeDue,
  filterCandidatesByAttention,
  filterCandidatesByStatus,
} from '../utils/examLogic';
import { ExamAcknowledgementModal } from './ExamAcknowledgementModal';
import { ExamCandidateDrawer } from './ExamCandidateDrawer';
import { stripBbaFromText } from '../utils/acknowledgementFormat';
import {
  captureWindowScrollAnchor,
  formatLiveSyncTime,
  restoreWindowScrollAnchor,
} from '../utils/liveSync';

interface ExamCandidatesPanelProps {
  selectedNotificationId: string;
  onSelectNotification: (id: string) => void;
  onNavigateToNotifications: () => void;
  isActive?: boolean;
}

const PAGE_SIZE = 25;
const VALID_KIND_TABS = ['reg', 'supp'] as const;
const VALID_PROGRAMMES = ['ALL', 'BALLB', 'LLB'] as const;
const VALID_STATUS_FILTERS = ['ALL', 'PAID', 'NOT_PAID', 'ACKNOWLEDGED'] as const;
const VALID_ATTENTION_FILTERS = [
  'ALL',
  'NEEDS_ATTENTION',
  'ALLOCATION_NEEDS_CONFIRMATION',
  'SURPLUS_SUGGESTION',
  'AUTO_ISSUE_BLOCKED',
  'UNALLOCATED_OVERPAID',
  'ACK_CONFLICT',
  'ACK_VOIDED_PAYMENT_MISSING',
  'REGULAR_PAID_SUPP_PENDING',
  'SUPP_PAID_REGULAR_PENDING',
  'NEEDS_VERIFICATION',
] as const;

function formatInr(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) return '—';
  const num = Number(amount);
  return `₹${num.toLocaleString('en-IN', {
    minimumFractionDigits: num % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function paidNotPaidCounts(items: ExamCandidateItem[]): { paid: number; notPaid: number } {
  let paid = 0;
  let notPaid = 0;
  for (const c of items) {
    if (c.registrationStatus === 'Paid' || c.registrationStatus === 'Acknowledged') {
      paid += 1;
    } else if (
      c.registrationStatus === 'Eligible' ||
      c.registrationStatus === 'Partially Paid'
    ) {
      notPaid += 1;
    }
  }
  return { paid, notPaid };
}

function storageKeyForNotif(notifId: string): string {
  return `rgil_cand_open_${notifId || 'none'}`;
}

function loadSavedOpenKeys(notifId: string): Set<string> {
  if (!notifId || typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(storageKeyForNotif(notifId));
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((v): v is string => typeof v === 'string'));
    }
  } catch {
    // ignore storage errors
  }
  return new Set();
}

function programmeSortRank(prog: NotificationProgrammeKey | string): number {
  if (prog === 'BALLB' || prog === 'B.A. LL.B. (5-Year)') return 1;
  return 2;
}

function programmeDisplayLabel(progKey: NotificationProgrammeKey): string {
  if (progKey === 'BALLB') return 'B.A. LL.B. (5-Year)';
  return 'LL.B. (3-Year)';
}

function primarySemesterForCandidate(c: ExamCandidateItem): number {
  if (c.kind === 'Regular') {
    return c.regularSemester ?? c.effectiveSemester ?? 0;
  }
  const sems = c.papers
    .filter((p) => p.selected !== false)
    .map((p) => p.semester)
    .filter((s) => Number.isInteger(s) && s > 0);
  if (sems.length > 0) return Math.min(...sems);
  const allPaperSems = c.papers
    .map((p) => p.semester)
    .filter((s) => Number.isInteger(s) && s > 0);
  return allPaperSems.length > 0 ? Math.min(...allPaperSems) : 0;
}

export const ExamCandidatesPanel: React.FC<ExamCandidatesPanelProps> = ({
  selectedNotificationId,
  onSelectNotification,
  onNavigateToNotifications,
  isActive = true,
}) => {
  const {
    examNotifications,
    paperCatalog,
    activeStudents,
    batchSemesterProgress,
    hasPermission,
    examFeesLastSynced,
    liveSyncStatus,
    liveLastSyncedAt,
    liveEventSeq,
    getCachedNotificationCandidates,
    fetchNotificationCandidates,
    fetchCandidatePaymentWhy,
    fetchPaymentCleanupReport,
    downloadPaymentCleanupCsv,
    saveStudentSupplementarySelection,
    setStudentSemesterOverride,
    clearStudentSemesterOverride,
    setStudentOptionalChoice,
    addStudentArrearAdjustment,
    deleteStudentArrearAdjustment,
    previewReconcileNotification,
    reconcileNotificationPayments,
    previewReconcileAllOpen,
    reconcileAllOpenNotifications,
    recalculateCandidateAllocations,
    confirmExamFeeAllocation,
    changeAllocationSemester,
    applyCrossTypeSurplusSuggestion,
    undoReconcileBatch,
    issueExamAcknowledgement,
    voidExamAcknowledgement,
    reissueAckWithRegNo,
    currentRoute,
    historyState,
    navigationNonce,
    navigate,
    updateRouteQuery,
    consumeRowHighlight,
    goBack,
    resetRouteFilters,
    showToast,
  } = useRecords();

  const canEdit = hasPermission('canEdit');
  const canAddOrEdit = canEdit || hasPermission('canAdd');

  const isCandidatesRoute = currentRoute.routeKey === 'exams/candidates';
  const qObj = useMemo(
    () => (isCandidatesRoute ? currentRoute.query : {}),
    [isCandidatesRoute, currentRoute.query],
  );

  const kindTab: 'Regular' | 'Supplementary' =
    parseEnumParam(qObj.tab, VALID_KIND_TABS, 'reg') === 'supp' ? 'Supplementary' : 'Regular';
  const programmeFilter: 'ALL' | NotificationProgrammeKey = parseEnumParam(
    qObj.prog,
    VALID_PROGRAMMES,
    'ALL',
  );
  const batchFilter = qObj.batch || 'ALL';
  const statusFilter: CandidateStatusFilterOption = parseEnumParam(
    qObj.status,
    VALID_STATUS_FILTERS,
    'ALL',
  );
  const attentionFilter: CandidateComponentAttentionFilter = parseEnumParam(
    qObj.show,
    VALID_ATTENTION_FILTERS,
    'ALL',
  );
  const search = qObj.q || '';
  const [searchInput, setSearchInput] = useState(search);

  useEffect(() => {
    setSearchInput((prev) => (prev.trim() === search ? prev : search));
  }, [search, navigationNonce]);

  const semesterPages = useMemo(() => parseSemPagesParam(qObj.sp), [qObj.sp]);
  const activeAckId = qObj.ackId || '';
  const activeCandId = qObj.candId || '';
  const activeCandTab: 'details' | 'why' = qObj.candTab === 'why' ? 'why' : 'details';

  const [cleanupReport, setCleanupReport] = useState<PaymentCleanupReport | null>(null);
  const [localCleanupModalOpen, setLocalCleanupModalOpen] = useState(false);
  const [exportingCleanupCsv, setExportingCleanupCsv] = useState(false);
  const cleanupReportOpen = qObj.cleanupReport === '1' || localCleanupModalOpen;

  const activeNotifId =
    selectedNotificationId ||
    examNotifications.find((n) => n.status === 'open')?.id ||
    examNotifications[0]?.id ||
    '';

  const [loading, setLoading] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [reconcileScope, setReconcileScope] = useState<'current' | 'all_open'>('current');
  const [reconcilePreview, setReconcilePreview] = useState<ReconcilePreviewResult | null>(null);
  const [reconcileReason, setReconcileReason] = useState('');
  const [recalculatingStuId, setRecalculatingStuId] = useState<string | null>(null);
  const [allocationBusyId, setAllocationBusyId] = useState<string | null>(null);
  const [undoModalOpen, setUndoModalOpen] = useState(false);
  const [undoReason, setUndoReason] = useState('');
  const [undoingBatch, setUndoingBatch] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [payload, setPayload] = useState<ExamNotificationCandidatesResponse | null>(() =>
    activeNotifId ? getCachedNotificationCandidates(activeNotifId) : null,
  );
  const [savingSelStuId, setSavingSelStuId] = useState<string | null>(null);
  const lastRevalidateAtRef = useRef<number>(0);
  const savedScrollYRef = useRef<number>(0);
  const wasActiveRef = useRef<boolean>(isActive);

  const updateCandidateQuery = useCallback(
    (
      patch: Record<string, string | number | boolean | null | undefined>,
      options?: {
        push?: boolean;
        highlightId?: string;
        openGroups?: string[];
        resetPages?: boolean;
      },
    ) => {
      if (!isCandidatesRoute) return;
      const base: Record<string, string | number | boolean | null | undefined> = {
        ...qObj,
        notif: qObj.notif || selectedNotificationId || undefined,
      };
      if (options?.resetPages) {
        delete base.sp;
      }
      updateRouteQuery({ ...base, ...patch }, options);
    },
    [isCandidatesRoute, qObj, selectedNotificationId, updateRouteQuery],
  );

  // Collapsible Programme -> Batch -> Semester keys (collapsed by default)
  const [openKeys, setOpenKeys] = useState<Set<string>>(() => {
    const sess = loadOpenGroupsFromSession('exams/candidates', activeNotifId);
    return sess.length > 0 ? new Set(sess) : loadSavedOpenKeys(activeNotifId);
  });

  // Restore openKeys when switching notification or navigating via Back/Forward
  useEffect(() => {
    if (historyState?.routeKey === 'exams/candidates' && Array.isArray(historyState.openGroups)) {
      setOpenKeys(new Set(historyState.openGroups));
      saveOpenGroupsToSession('exams/candidates', activeNotifId, historyState.openGroups);
      return;
    }
    const sess = loadOpenGroupsFromSession('exams/candidates', activeNotifId);
    if (sess.length > 0) {
      setOpenKeys(new Set(sess));
      return;
    }
    setOpenKeys(loadSavedOpenKeys(activeNotifId));
  }, [activeNotifId, navigationNonce]);

  const persistOpenKeys = useCallback(
    (next: Set<string>) => {
      setOpenKeys(next);
      const arr = Array.from(next);
      saveOpenGroupsToSession('exams/candidates', activeNotifId, arr);
      if (!activeNotifId || typeof window === 'undefined') return;
      try {
        window.localStorage.setItem(storageKeyForNotif(activeNotifId), JSON.stringify(arr));
      } catch {
        // ignore quota errors
      }
    },
    [activeNotifId],
  );

  // Semester override modal
  const [overrideModal, setOverrideModal] = useState<ExamCandidateItem | null>(null);
  const [overrideSem, setOverrideSem] = useState<number>(1);
  const [overrideExtraSems, setOverrideExtraSems] = useState<number[]>([]);
  const [overrideReason, setOverrideReason] = useState('');
  const [savingOverride, setSavingOverride] = useState(false);

  // Add arrear modal
  const [addArrearModal, setAddArrearModal] = useState<{
    studentId: string;
    studentName: string;
    regNo: string;
    courseKey: 'LLB' | 'BALLB';
  } | null>(null);
  const [addArrearSem, setAddArrearSem] = useState<number>(1);
  const [addArrearPaperCode, setAddArrearPaperCode] = useState<string>('');
  const [addArrearReason, setAddArrearReason] = useState('');
  const [savingArrear, setSavingArrear] = useState(false);

  // Remove arrear modal (avoids window.prompt)
  const [removeArrearModal, setRemoveArrearModal] = useState<{
    candidate: ExamCandidateItem;
    semester: number;
    paperCode: string;
    paperName: string;
  } | null>(null);
  const [removeArrearReason, setRemoveArrearReason] = useState('Cleared/Exempt per university record');

  // Add arrear to any active student (not yet in supplementary list)
  const [extraStuQuery, setExtraStuQuery] = useState('');

  // Acknowledgement Receipt Modal (URL-driven via ?ackId=...) & Partial Issue Modal
  const [issuedAckOverride, setIssuedAckOverride] = useState<ExamAcknowledgementRecord | null>(null);
  const [issuingAckStuId, setIssuingAckStuId] = useState<string | null>(null);
  const [partialAckModal, setPartialAckModal] = useState<CombinedExamCandidate | null>(null);
  const [partialAckReason, setPartialAckReason] = useState('');
  const [reissueRegNoModal, setReissueRegNoModal] = useState<{
    candidate: CombinedExamCandidate;
    ack: ExamAcknowledgementRecord;
  } | null>(null);
  const [reissueRegNoReason, setReissueRegNoReason] = useState(
    'University Register Number allotted — updating acknowledgement',
  );
  const [reissuingWithRegNo, setReissuingWithRegNo] = useState(false);

  // Mandatory reason prompt when unticking a supplementary paper
  const [untickModal, setUntickModal] = useState<{
    candidate: ExamCandidateItem;
    paperCode: string;
    paperName: string;
  } | null>(null);
  const [untickReason, setUntickReason] = useState('');

  // Per-student optional exception modal
  const [exceptionModal, setExceptionModal] = useState<{
    candidate: ExamCandidateItem;
    semester: number;
    optionalGroup: string;
    currentPaperCode: string;
    options: Array<{ paperCode: string; paperName: string }>;
  } | null>(null);
  const [exceptionPaperCode, setExceptionPaperCode] = useState('');
  const [exceptionReason, setExceptionReason] = useState('');
  const [savingException, setSavingException] = useState(false);

  const loadCandidates = useCallback(
    async (opts?: { forceRefresh?: boolean; silent?: boolean }) => {
      if (!activeNotifId) {
        setPayload(null);
        return;
      }
      const forceRefresh = Boolean(opts?.forceRefresh);
      const cached = !forceRefresh ? getCachedNotificationCandidates(activeNotifId) : null;
      if (cached && opts?.silent !== true) {
        setPayload((prev) => (prev === cached ? prev : cached));
      }
      const showSpinner = forceRefresh || !cached;
      if (showSpinner && !opts?.silent) {
        setLoading(true);
      }
      setLoadError(null);
      try {
        lastRevalidateAtRef.current = Date.now();
        const resp = await fetchNotificationCandidates(activeNotifId, { forceRefresh });
        setPayload((prev) => (prev === resp ? prev : resp));
      } catch (err) {
        if (!cached) {
          setLoadError(err instanceof Error ? err.message : 'Unable to load candidate list.');
        }
      } finally {
        if (showSpinner && !opts?.silent) {
          setLoading(false);
        }
      }
    },
    [activeNotifId, fetchNotificationCandidates, getCachedNotificationCandidates],
  );

  useEffect(() => {
    if (!activeNotifId) {
      setPayload(null);
      return;
    }
    const cached = getCachedNotificationCandidates(activeNotifId);
    if (cached) {
      setPayload((prev) => (prev === cached ? prev : cached));
      setLoadError(null);
    } else {
      setPayload(null);
    }
    void loadCandidates();
  }, [activeNotifId, getCachedNotificationCandidates, loadCandidates]);

  useEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = isActive;
    if (typeof window === 'undefined') return;
    if (wasActive && !isActive) {
      savedScrollYRef.current = window.scrollY;
    } else if (!wasActive && isActive) {
      const targetY = savedScrollYRef.current;
      if (targetY > 0 && !historyState?.scrollY) {
        window.requestAnimationFrame(() => {
          window.scrollTo({ top: targetY, behavior: 'auto' });
        });
      }
      if (activeNotifId) {
        lastRevalidateAtRef.current = Date.now();
        void loadCandidates({ silent: true });
      }
    }
  }, [activeNotifId, historyState?.scrollY, isActive, loadCandidates]);

  // Keep candidate fee status synced with live SSE events (and visible-tab 3s fallback) while preserving scroll and view state
  useEffect(() => {
    if (!activeNotifId || !isActive) return;
    const silentCheck = (minIntervalMs: number) => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastRevalidateAtRef.current < minIntervalMs) return;
      const scrollY = captureWindowScrollAnchor();
      void loadCandidates({ silent: true }).finally(() => {
        restoreWindowScrollAnchor(scrollY);
      });
    };
    const onFocus = () => silentCheck(800);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') silentCheck(800);
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [activeNotifId, examFeesLastSynced, isActive, loadCandidates]);

  useEffect(() => {
    if (!activeNotifId || !isActive || liveEventSeq <= 0) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const timer = window.setTimeout(() => {
      const scrollY = captureWindowScrollAnchor();
      void loadCandidates({ silent: true }).finally(() => {
        restoreWindowScrollAnchor(scrollY);
      });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [activeNotifId, isActive, liveEventSeq, loadCandidates]);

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

  const closeCleanupReport = useCallback(() => {
    setLocalCleanupModalOpen(false);
    if (qObj.cleanupReport === '1') {
      updateCandidateQuery({ cleanupReport: undefined });
    }
  }, [qObj.cleanupReport, updateCandidateQuery]);

  const handleExportCleanupCsv = async () => {
    setExportingCleanupCsv(true);
    try {
      await downloadPaymentCleanupCsv();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to export cleanup report CSV.');
    } finally {
      setExportingCleanupCsv(false);
    }
  };

  const combinedByStudentId = useMemo(() => {
    const map = new Map<string, CombinedExamCandidate>();
    for (const c of payload?.combined || []) {
      map.set(c.studentId, c);
    }
    return map;
  }, [payload?.combined]);

  const activeAckModal = useMemo<ExamAcknowledgementRecord | null>(() => {
    if (!activeAckId) return null;
    if (issuedAckOverride && issuedAckOverride.id === activeAckId) {
      return issuedAckOverride;
    }
    for (const c of payload?.combined || []) {
      if (c.acknowledgement?.id === activeAckId) return c.acknowledgement;
    }
    for (const a of payload?.acknowledgements || []) {
      if (a.id === activeAckId) return a;
    }
    return null;
  }, [activeAckId, issuedAckOverride, payload?.acknowledgements, payload?.combined]);

  const activeAckMeta = useMemo(() => {
    if (!activeAckModal) return null;
    const comb = combinedByStudentId.get(activeAckModal.studentId);
    if (comb) {
      return { fullName: comb.fullName, course: comb.course, batch: comb.batch };
    }
    const stu = activeStudents.find((s) => s.id === activeAckModal.studentId);
    if (stu) {
      return { fullName: stu.fullName, course: stu.course, batch: stu.batch };
    }
    return null;
  }, [activeAckModal, activeStudents, combinedByStudentId]);

  useRouteRestoration({
    routeKey: 'exams/candidates',
    ready: isActive && !loading && payload !== null,
    historyState,
    navigationNonce,
    onConsumeHighlight: consumeRowHighlight,
  });

  useEffect(() => {
    if (!isActive || (!activeAckModal && !activeCandId && !cleanupReportOpen)) return;
    if (
      overrideModal ||
      addArrearModal ||
      removeArrearModal ||
      untickModal ||
      exceptionModal ||
      partialAckModal ||
      reconcilePreview ||
      undoModalOpen
    ) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (cleanupReportOpen) {
          closeCleanupReport();
        } else {
          goBack('exams/candidates');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeAckModal,
    activeCandId,
    addArrearModal,
    cleanupReportOpen,
    closeCleanupReport,
    exceptionModal,
    goBack,
    isActive,
    overrideModal,
    partialAckModal,
    reconcilePreview,
    removeArrearModal,
    undoModalOpen,
    untickModal,
  ]);

  const activeList = useMemo(() => {
    if (!payload) return [];
    return kindTab === 'Regular' ? payload.regular : payload.arrears;
  }, [kindTab, payload]);

  const batchOptions = useMemo(() => {
    const set = new Set<string>();
    for (const c of activeList) {
      const cProg = c.notificationProgrammeKey || c.courseKey;
      if (programmeFilter !== 'ALL' && cProg !== programmeFilter) continue;
      if (c.batch) set.add(c.batch);
    }
    return Array.from(set).sort().reverse();
  }, [activeList, programmeFilter]);

  const filteredList = useMemo(() => {
    const attentionMatched = filterCandidatesByAttention(activeList, attentionFilter);
    const statusMatched = filterCandidatesByStatus(attentionMatched, statusFilter);
    const q = search.trim().toLowerCase();
    return statusMatched.filter((c) => {
      const cProg = c.notificationProgrammeKey || c.courseKey;
      if (programmeFilter !== 'ALL' && cProg !== programmeFilter) return false;
      if (batchFilter !== 'ALL' && c.batch !== batchFilter) return false;
      if (q) {
        const hay = `${c.regNo} ${c.admissionNo || ''} ${c.fullName} ${c.fatherName} ${c.batch} ${c.pendingBadge || ''} ${c.papers
          .map((p) => `${p.paperCode} ${p.paperName}`)
          .join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [activeList, attentionFilter, batchFilter, programmeFilter, search, statusFilter]);

  // Build 3-level nested hierarchy: Programme -> Batch -> Semester
  const groupedHierarchy = useMemo(() => {
    const byProg = new Map<NotificationProgrammeKey, ExamCandidateItem[]>();
    for (const item of filteredList) {
      const progKey = (item.notificationProgrammeKey || item.courseKey) as NotificationProgrammeKey;
      const list = byProg.get(progKey) || [];
      list.push(item);
      byProg.set(progKey, list);
    }

    const sortedProgs = Array.from(byProg.entries()).sort(
      ([a], [b]) => programmeSortRank(a) - programmeSortRank(b),
    );

    return sortedProgs.map(([progKey, progItems]) => {
      const progCounts = paidNotPaidCounts(progItems);
      const byBatch = new Map<string, ExamCandidateItem[]>();
      for (const item of progItems) {
        const batchName = item.batch || 'Unspecified Batch';
        const list = byBatch.get(batchName) || [];
        list.push(item);
        byBatch.set(batchName, list);
      }

      const batches = Array.from(byBatch.entries())
        .sort(([a], [b]) => b.localeCompare(a))
        .map(([batchName, batchItems]) => {
          const batchCounts = paidNotPaidCounts(batchItems);
          const bySem = new Map<number, ExamCandidateItem[]>();
          for (const item of batchItems) {
            const sem = primarySemesterForCandidate(item);
            const list = bySem.get(sem) || [];
            list.push(item);
            bySem.set(sem, list);
          }

          const semesters = Array.from(bySem.entries())
            .sort(([a], [b]) => a - b)
            .map(([sem, semItems]) => {
              const semCounts = paidNotPaidCounts(semItems);
              const sortedItems = [...semItems].sort((x, y) =>
                String(x.regNo || x.studentId || '').localeCompare(String(y.regNo || y.studentId || '')),
              );
              return {
                key: `sem:${progKey}:${batchName}:${sem}`,
                semester: sem,
                items: sortedItems,
                paidCount: semCounts.paid,
                notPaidCount: semCounts.notPaid,
              };
            });

          return {
            key: `batch:${progKey}:${batchName}`,
            batch: batchName,
            totalCount: batchItems.length,
            paidCount: batchCounts.paid,
            notPaidCount: batchCounts.notPaid,
            semesters,
          };
        });

      return {
        key: `prog:${progKey}`,
        programmeKey: progKey,
        programmeLabel: programmeDisplayLabel(progKey),
        totalCount: progItems.length,
        paidCount: progCounts.paid,
        notPaidCount: progCounts.notPaid,
        batches,
      };
    });
  }, [filteredList]);

  const orderedCandidateEntries = useMemo(() => {
    const out: Array<{ studentId: string; item: ExamCandidateItem }> = [];
    const seen = new Set<string>();
    for (const pg of groupedHierarchy) {
      for (const bg of pg.batches) {
        for (const sg of bg.semesters) {
          for (const item of sg.items) {
            if (!seen.has(item.studentId)) {
              seen.add(item.studentId);
              out.push({ studentId: item.studentId, item });
            }
          }
        }
      }
    }
    return out;
  }, [groupedHierarchy]);

  const missingRegularSemestersHint = useMemo(() => {
    if (!payload) return null;
    const semMap = payload.notification.semestersByProgramme || {};
    const missingItems: Array<{
      programmeLabel: string;
      semester: number;
      behindBatches: Array<{ batch: string; currentSemester: number }>;
    }> = [];
    for (const courseKey of ['BALLB', 'LLB'] as const) {
      const covered = semMap[courseKey] || [];
      for (const sem of covered) {
        const matched = payload.regular.some(
          (c) => c.courseKey === courseKey && c.regularSemester === sem,
        );
        if (matched) continue;
        const behindBatches = batchSemesterProgress
          .filter(
            (bp) =>
              bp.courseKey === courseKey &&
              bp.studentCount > 0 &&
              bp.currentSemester > 0 &&
              bp.currentSemester < sem &&
              bp.currentSemester === sem - 1,
          )
          .map((bp) => ({ batch: bp.batch, currentSemester: bp.currentSemester }));
        if (behindBatches.length > 0) {
          missingItems.push({
            programmeLabel: programmeDisplayLabel(courseKey),
            semester: sem,
            behindBatches,
          });
        }
      }
    }
    return missingItems.length > 0 ? missingItems : null;
  }, [batchSemesterProgress, payload]);

  const activeCandIndex = useMemo(() => {
    if (!activeCandId) return -1;
    return orderedCandidateEntries.findIndex((entry) => entry.studentId === activeCandId);
  }, [activeCandId, orderedCandidateEntries]);

  const activeDrawerCandidate = useMemo(() => {
    if (!activeCandId) return null;
    return combinedByStudentId.get(activeCandId) || null;
  }, [activeCandId, combinedByStudentId]);

  const activeDrawerItem = useMemo(() => {
    if (!activeCandId) return null;
    if (activeCandIndex >= 0) return orderedCandidateEntries[activeCandIndex].item;
    return activeList.find((item) => item.studentId === activeCandId) || null;
  }, [activeCandId, activeCandIndex, activeList, orderedCandidateEntries]);

  const handleOpenDrawer = useCallback(
    (studentId: string, tab: 'details' | 'why') => {
      updateCandidateQuery(
        {
          candId: studentId,
          candTab: tab === 'why' ? 'why' : undefined,
        },
        {
          push: true,
          highlightId: studentId,
          openGroups: Array.from(openKeys),
        },
      );
    },
    [openKeys, updateCandidateQuery],
  );

  const handleStepDrawerCandidate = useCallback(
    (direction: -1 | 1) => {
      if (activeCandIndex < 0) return;
      const nextIdx = activeCandIndex + direction;
      if (nextIdx < 0 || nextIdx >= orderedCandidateEntries.length) return;
      const nextStuId = orderedCandidateEntries[nextIdx].studentId;
      updateCandidateQuery(
        {
          candId: nextStuId,
          candTab: activeCandTab === 'why' ? 'why' : undefined,
        },
        {
          openGroups: Array.from(openKeys),
        },
      );
    },
    [activeCandIndex, activeCandTab, openKeys, orderedCandidateEntries, updateCandidateQuery],
  );

  const ackConflictCandidates = useMemo(
    () => (payload?.combined || []).filter((c) => c.hasAckConflict),
    [payload?.combined],
  );

  const allHierarchyKeys = useMemo(() => {
    const keys: string[] = [];
    for (const p of groupedHierarchy) {
      keys.push(p.key);
      for (const b of p.batches) {
        keys.push(b.key);
        for (const s of b.semesters) {
          keys.push(s.key);
        }
      }
    }
    return keys;
  }, [groupedHierarchy]);

  const searchActive = search.trim().length > 0;

  const isGroupOpen = useCallback(
    (key: string) => searchActive || openKeys.has(key),
    [openKeys, searchActive],
  );

  const toggleGroupKey = useCallback(
    (key: string) => {
      const next = new Set(openKeys);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      persistOpenKeys(next);
    },
    [openKeys, persistOpenKeys],
  );

  const handleExpandAll = () => {
    persistOpenKeys(new Set(allHierarchyKeys));
  };

  const handleCollapseAll = () => {
    persistOpenKeys(new Set());
  };

  const handleOpenReconcilePreview = async (scope: 'current' | 'all_open' = 'current') => {
    if (scope === 'current' && !activeNotifId) return;
    setLoadingPreview(true);
    try {
      const preview =
        scope === 'all_open'
          ? await previewReconcileAllOpen()
          : await previewReconcileNotification(activeNotifId);
      setReconcileScope(scope);
      setReconcileReason('');
      setReconcilePreview(preview);
    } catch {
      // toast handled in context
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleApplyReconcile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (reconcileScope === 'current' && !activeNotifId) return;
    setReconciling(true);
    try {
      if (reconcileScope === 'all_open') {
        await reconcileAllOpenNotifications(reconcileReason.trim() || undefined);
        setReconcilePreview(null);
        setReconcileReason('');
        await loadCandidates({ forceRefresh: true });
      } else {
        const resp = await reconcileNotificationPayments(
          activeNotifId,
          reconcileReason.trim() || undefined,
        );
        setPayload(resp);
        setReconcilePreview(null);
        setReconcileReason('');
      }
    } catch {
      // toast handled in context
    } finally {
      setReconciling(false);
    }
  };

  const handleConfirmUndoReconcile = async (e: React.FormEvent) => {
    e.preventDefault();
    const batch = payload?.latestReconcileBatch;
    if (!batch || batch.undoneAt) return;
    setUndoingBatch(true);
    try {
      await undoReconcileBatch(
        batch.id,
        undoReason.trim() || 'Undone from Candidates reconciliation bar',
      );
      setUndoModalOpen(false);
      setUndoReason('');
      await loadCandidates();
    } catch {
      // toast handled in context
    } finally {
      setUndoingBatch(false);
    }
  };

  const applySupplementaryPaperChange = async (
    candidate: ExamCandidateItem,
    paperCode: string,
    nextSelected: boolean,
    untickReasonText?: string,
  ) => {
    if (!activeNotifId || !payload) return;
    const nextPapers = candidate.papers.map((p) =>
      p.paperCode === paperCode
        ? { ...p, selected: nextSelected, untickReason: nextSelected ? undefined : untickReasonText }
        : p,
    );
    const selectedPapers = nextPapers.filter((p) => p.selected !== false);
    const selectedPaperCodes = selectedPapers.map((p) => p.paperCode);
    const untickedReasons: Record<string, string> = {};
    for (const p of nextPapers) {
      if (p.selected === false) {
        const codeUpper = p.paperCode.toUpperCase();
        const reasonVal =
          codeUpper === paperCode.toUpperCase() && untickReasonText
            ? untickReasonText
            : p.untickReason || 'Excluded for this session';
        untickedReasons[codeUpper] = reasonVal;
      }
    }
    const calc = computeSupplementaryFeeDue(selectedPapers, payload.notification.feeSchedule);

    setPayload((prev) =>
      prev
        ? {
            ...prev,
            arrears: prev.arrears.map((c) =>
              c.studentId === candidate.studentId
                ? {
                    ...c,
                    papers: nextPapers,
                    selectedPaperCodes,
                    semesterBreakdown: calc.semesterBreakdown,
                    feeDue: calc.totalFee,
                  }
                : c,
            ),
          }
        : prev,
    );

    setSavingSelStuId(candidate.studentId);
    try {
      const resp = await saveStudentSupplementarySelection(activeNotifId, {
        studentId: candidate.studentId,
        selectedPaperCodes,
        untickedReasons,
        reason:
          untickReasonText ||
          `Updated supplementary paper selection for ${candidate.regNo || candidate.fullName}`,
      });
      if (resp) {
        setPayload(resp);
      }
    } catch {
      await loadCandidates();
    } finally {
      setSavingSelStuId(null);
    }
  };

  const handleToggleSupplementaryPaper = async (
    candidate: ExamCandidateItem,
    paperCode: string,
    paperName: string,
    currentlySelected: boolean,
  ) => {
    if (currentlySelected) {
      setUntickReason('');
      setUntickModal({ candidate, paperCode, paperName });
      return;
    }
    await applySupplementaryPaperChange(candidate, paperCode, true);
  };

  const handleConfirmUntickPaper = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!untickModal) return;
    const clean = untickReason.trim();
    if (!clean) {
      showToast('Enter a mandatory reason before unticking this supplementary paper.');
      return;
    }
    const target = untickModal;
    setUntickModal(null);
    await applySupplementaryPaperChange(target.candidate, target.paperCode, false, clean);
  };

  const handleSelectOptional = async (
    c: ExamCandidateItem,
    semester: number,
    paperCode: string,
  ) => {
    if (!paperCode) return;
    try {
      await setStudentOptionalChoice(c.studentId, {
        semester,
        paperCode,
        reason: `Selected in notification ${payload?.notification.title || ''}`,
        isException: true,
      });
      await loadCandidates();
    } catch {
      // toast handled in context
    }
  };

  const openExceptionModalForPaper = (
    c: ExamCandidateItem,
    semester: number,
    optionalGroup: string,
    currentPaperCode: string,
  ) => {
    const options = paperCatalog
      .filter(
        (p) =>
          p.courseKey === c.courseKey &&
          p.semester === semester &&
          p.paperType === 'optional' &&
          (!optionalGroup || p.optionalGroup === optionalGroup),
      )
      .sort((a, b) => a.paperOrder - b.paperOrder || a.paperCode.localeCompare(b.paperCode))
      .map((p) => ({ paperCode: p.paperCode, paperName: p.paperName }));

    setExceptionModal({
      candidate: c,
      semester,
      optionalGroup,
      currentPaperCode,
      options,
    });
    const otherOpt = options.find((o) => o.paperCode !== currentPaperCode);
    setExceptionPaperCode(otherOpt?.paperCode || currentPaperCode);
    setExceptionReason('');
  };

  const handleSaveExceptionModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!exceptionModal || !exceptionPaperCode) return;
    const clean = exceptionReason.trim();
    if (!clean) {
      showToast('Enter a mandatory reason for overriding this student’s optional paper.');
      return;
    }
    setSavingException(true);
    try {
      await setStudentOptionalChoice(exceptionModal.candidate.studentId, {
        semester: exceptionModal.semester,
        paperCode: exceptionPaperCode,
        reason: clean,
        isException: true,
      });
      setExceptionModal(null);
      await loadCandidates();
    } finally {
      setSavingException(false);
    }
  };

  const handleIssueAckDirect = async (comb: CombinedExamCandidate) => {
    if (!activeNotifId) return;
    setIssuingAckStuId(comb.studentId);
    try {
      const resp = await issueExamAcknowledgement(activeNotifId, {
        studentId: comb.studentId,
      });
      setPayload(resp);
      setIssuedAckOverride(resp.acknowledgement);
      updateCandidateQuery(
        { ackId: resp.acknowledgement.id },
        { push: true, highlightId: comb.studentId, openGroups: Array.from(openKeys) },
      );
    } catch {
      // toast handled in context
    } finally {
      setIssuingAckStuId(null);
    }
  };

  const handleReissueAck = async (comb: CombinedExamCandidate, voidedAckId: string) => {
    if (!activeNotifId) return;
    setIssuingAckStuId(comb.studentId);
    try {
      const resp = await issueExamAcknowledgement(activeNotifId, {
        studentId: comb.studentId,
        replacesAckId: voidedAckId,
      });
      setPayload(resp);
      setIssuedAckOverride(resp.acknowledgement);
      updateCandidateQuery(
        { ackId: resp.acknowledgement.id },
        { push: true, highlightId: comb.studentId, openGroups: Array.from(openKeys) },
      );
    } catch {
      // toast handled in context
    } finally {
      setIssuingAckStuId(null);
    }
  };

  const handleRecalculateCandidateAllocations = async (studentId: string) => {
    if (!activeNotifId || recalculatingStuId) return;
    setRecalculatingStuId(studentId);
    try {
      const resp = await recalculateCandidateAllocations(activeNotifId, studentId);
      setPayload(resp);
    } catch {
      // toast handled in context
    } finally {
      setRecalculatingStuId(null);
    }
  };

  const handleConfirmAllocation = async (allocationId: string) => {
    if (allocationBusyId) return;
    setAllocationBusyId(allocationId);
    try {
      const resp = await confirmExamFeeAllocation(allocationId);
      if (resp.notification?.id === activeNotifId) {
        setPayload(resp);
      } else {
        await loadCandidates({ forceRefresh: true });
      }
    } catch {
      // toast handled in context
    } finally {
      setAllocationBusyId(null);
    }
  };

  const handleChangeAllocationSemester = async (
    allocationId: string,
    targetRegistrationId: string,
  ) => {
    if (allocationBusyId) return;
    setAllocationBusyId(allocationId);
    try {
      const resp = await changeAllocationSemester(allocationId, targetRegistrationId);
      if (resp.notification?.id === activeNotifId) {
        setPayload(resp);
      } else {
        await loadCandidates({ forceRefresh: true });
      }
    } catch {
      // toast handled in context
    } finally {
      setAllocationBusyId(null);
    }
  };

  const handleApplySurplusSuggestion = async (sugg: CrossTypeSurplusSuggestion) => {
    if (!activeNotifId || !activeCandId || allocationBusyId) return;
    const busyKey = `surplus-${sugg.sourceFeeId}-${sugg.targetRegistrationId}`;
    setAllocationBusyId(busyKey);
    try {
      const resp = await applyCrossTypeSurplusSuggestion(activeNotifId, activeCandId, {
        sourceFeeId: sugg.sourceFeeId,
        targetRegistrationId: sugg.targetRegistrationId,
        reason: sugg.message,
      });
      setPayload(resp);
    } catch {
      // toast handled in context
    } finally {
      setAllocationBusyId(null);
    }
  };

  const handleConfirmPartialAck = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeNotifId || !partialAckModal) return;
    const clean = partialAckReason.trim();
    if (!clean) {
      showToast('Enter a mandatory reason to issue a partial acknowledgement.');
      return;
    }
    const target = partialAckModal;
    setIssuingAckStuId(target.studentId);
    try {
      const resp = await issueExamAcknowledgement(activeNotifId, {
        studentId: target.studentId,
        partial: true,
        reason: clean,
      });
      setPayload(resp);
      setPartialAckModal(null);
      setPartialAckReason('');
      setIssuedAckOverride(resp.acknowledgement);
      updateCandidateQuery(
        { ackId: resp.acknowledgement.id },
        { push: true, highlightId: target.studentId, openGroups: Array.from(openKeys) },
      );
    } finally {
      setIssuingAckStuId(null);
    }
  };

  const handleVoidOrReissueAck = async (
    ackId: string,
    options: { reason: string; reissue: boolean },
  ) => {
    if (!activeNotifId) return;
    const resp = await voidExamAcknowledgement(activeNotifId, ackId, options);
    setPayload(resp);
    const nextAck = resp.reissued || resp.voided;
    setIssuedAckOverride(nextAck);
    if (nextAck && nextAck.id !== activeAckId) {
      updateCandidateQuery({ ackId: nextAck.id });
    }
  };

  const handleConfirmReissueWithRegNo = async (ackId: string, reason: string) => {
    if (!activeNotifId) return;
    setReissuingWithRegNo(true);
    try {
      const resp = await reissueAckWithRegNo(activeNotifId, ackId, reason);
      setPayload(resp);
      setReissueRegNoModal(null);
      setIssuedAckOverride(resp.reissued);
      updateCandidateQuery(
        { ackId: resp.reissued.id },
        { push: true, highlightId: resp.reissued.studentId, openGroups: Array.from(openKeys) },
      );
    } finally {
      setReissuingWithRegNo(false);
    }
  };

  const openOverride = (c: ExamCandidateItem) => {
    setOverrideModal(c);
    setOverrideSem(c.effectiveSemester || 1);
    setOverrideExtraSems([]);
    setOverrideReason(c.semesterOverrideReason || '');
  };

  const handleSaveOverride = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!overrideModal || !overrideReason.trim()) {
      showToast('Enter a reason for the semester override.');
      return;
    }
    setSavingOverride(true);
    try {
      await setStudentSemesterOverride(overrideModal.studentId, {
        overrideSemester: overrideSem,
        additionalSemesters: overrideExtraSems.filter((s) => s !== overrideSem),
        reason: overrideReason.trim(),
      });
      setOverrideModal(null);
      await loadCandidates();
    } finally {
      setSavingOverride(false);
    }
  };

  const handleClearOverride = async (c: ExamCandidateItem) => {
    try {
      await clearStudentSemesterOverride(c.studentId, 'Reverted to auto-detected semester');
      await loadCandidates();
    } catch {
      // toast handled in context
    }
  };

  const openAddArrearForStudent = (stu: {
    studentId: string;
    studentName: string;
    regNo: string;
    courseKey: 'LLB' | 'BALLB';
  }) => {
    setAddArrearModal(stu);
    setAddArrearSem(1);
    const firstPaper = paperCatalog.find(
      (p) => p.courseKey === stu.courseKey && p.semester === 1,
    );
    setAddArrearPaperCode(firstPaper?.paperCode || '');
    setAddArrearReason('');
  };

  const catalogForModalSem = useMemo(() => {
    if (!addArrearModal) return [];
    return paperCatalog.filter(
      (p) => p.courseKey === addArrearModal.courseKey && p.semester === addArrearSem,
    );
  }, [addArrearModal, addArrearSem, paperCatalog]);

  useEffect(() => {
    if (
      catalogForModalSem.length > 0 &&
      !catalogForModalSem.some((p) => p.paperCode === addArrearPaperCode)
    ) {
      setAddArrearPaperCode(catalogForModalSem[0].paperCode);
    }
  }, [addArrearPaperCode, catalogForModalSem]);

  const handleSaveManualArrear = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!addArrearModal || !activeNotifId || !addArrearPaperCode || !addArrearReason.trim()) {
      showToast('Select a paper and enter a reason.');
      return;
    }
    setSavingArrear(true);
    const paperMeta = paperCatalog.find((p) => p.paperCode === addArrearPaperCode);
    try {
      await addStudentArrearAdjustment(activeNotifId, {
        studentId: addArrearModal.studentId,
        semester: addArrearSem,
        paperCode: addArrearPaperCode,
        paperName: paperMeta?.paperName || addArrearPaperCode,
        action: 'add',
        reason: addArrearReason.trim(),
      });
      setAddArrearModal(null);
      await loadCandidates();
    } finally {
      setSavingArrear(false);
    }
  };

  const handleRemoveOrRevertPaper = async (
    c: ExamCandidateItem,
    semester: number,
    paperCode: string,
    paperName: string,
    manualAdjustmentId?: string,
  ) => {
    if (!activeNotifId) return;
    if (manualAdjustmentId) {
      await deleteStudentArrearAdjustment(activeNotifId, manualAdjustmentId, 'Reverted manual add');
      await loadCandidates();
      return;
    }
    setRemoveArrearReason('Cleared/Exempt per university record');
    setRemoveArrearModal({ candidate: c, semester, paperCode, paperName });
  };

  const confirmRemoveArrear = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!removeArrearModal || !activeNotifId || !removeArrearReason.trim()) return;
    setSavingArrear(true);
    try {
      await addStudentArrearAdjustment(activeNotifId, {
        studentId: removeArrearModal.candidate.studentId,
        semester: removeArrearModal.semester,
        paperCode: removeArrearModal.paperCode,
        paperName: removeArrearModal.paperName,
        action: 'remove',
        reason: removeArrearReason.trim(),
      });
      setRemoveArrearModal(null);
      await loadCandidates();
    } finally {
      setSavingArrear(false);
    }
  };

  const extraStudentsSuggestions = useMemo(() => {
    const q = extraStuQuery.trim().toLowerCase();
    if (q.length < 2) return [];
    return activeStudents
      .filter(
        (s) =>
          s.status !== 'Discontinued' &&
          s.transferStatus !== 'Transferred Out' &&
          `${s.regNo} ${s.admissionNo} ${s.fullName}`.toLowerCase().includes(q),
      )
      .slice(0, 6);
  }, [activeStudents, extraStuQuery]);

  if (examNotifications.length === 0) {
    return (
      <div className="p-8 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-center flex flex-col items-center gap-2">
        <span className="material-symbols-outlined text-[32px] text-light-primary" aria-hidden="true">
          assignment_ind
        </span>
        <h3 className="font-title text-title-sm text-light-on-surface">
          Create an Exam Notification First
        </h3>
        <p className="font-body text-body-md text-light-on-surface-variant max-w-md">
          Create an exam notification to automatically detect active batches and generate Regular and Supplementary candidate lists.
        </p>
        <div className="flex items-center gap-2 mt-2">
          <button
            type="button"
            onClick={onNavigateToNotifications}
            className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer"
          >
            Go to Notifications
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-gutter-md">
      {/* Selector & Summary Bar */}
      <div className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <label className="font-label text-label-md text-light-on-surface-variant">
              Notification:
            </label>
            <select
              value={activeNotifId}
              onChange={(e) => {
                onSelectNotification(e.target.value);
              }}
              className="min-w-[280px] px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md text-light-on-surface"
            >
              {examNotifications.map((n) => (
                <option key={n.id} value={n.id}>
                  [{n.status.toUpperCase()}] {stripBbaFromText(n.title)}
                  {n.sessionLabel ? ` (${n.sessionLabel})` : ''}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void loadCandidates({ forceRefresh: true })}
              disabled={loading}
              className="px-3 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-low font-label text-label-md text-light-primary cursor-pointer disabled:opacity-60"
            >
              {loading ? 'Refreshing...' : 'Refresh List'}
            </button>
            <span
              title={
                liveSyncStatus === 'live'
                  ? 'Live event stream connected'
                  : liveSyncStatus === 'reconnecting'
                    ? 'Reconnecting live stream (3s fallback active)'
                    : 'Offline / 3s visible-tab polling fallback'
              }
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xs border border-light-outline-variant bg-light-surface-container-low font-label text-label-sm text-light-on-surface tabular-nums"
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  liveSyncStatus === 'live'
                    ? 'bg-emerald-600'
                    : liveSyncStatus === 'reconnecting'
                      ? 'bg-amber-500 animate-pulse'
                      : 'bg-slate-400'
                }`}
                aria-hidden="true"
              />
              <span>
                {liveSyncStatus === 'live'
                  ? 'Live'
                  : liveSyncStatus === 'reconnecting'
                    ? 'Reconnecting'
                    : 'Offline'}
              </span>
              <span className="text-light-on-surface-variant">·</span>
              <span className="font-mono text-[11px] text-light-on-surface-variant">
                Last synced {formatLiveSyncTime(liveLastSyncedAt || examFeesLastSynced)}
              </span>
            </span>
            {canAddOrEdit && (
              <>
                <button
                  type="button"
                  onClick={() => void handleOpenReconcilePreview()}
                  disabled={loadingPreview || reconciling || !activeNotifId}
                  className="inline-flex items-center gap-1 px-3 py-2 rounded-sm bg-light-tertiary-container text-light-on-tertiary-container font-label text-label-md cursor-pointer disabled:opacity-60"
                >
                  <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                    sync
                  </span>
                  <span>
                    {loadingPreview
                      ? 'Checking...'
                      : reconciling
                        ? 'Applying...'
                        : 'Reconcile Fee Receipts'}
                  </span>
                </button>
                {payload?.latestReconcileBatch && !payload.latestReconcileBatch.undoneAt && (
                  <button
                    type="button"
                    onClick={() => {
                      setUndoReason('');
                      setUndoModalOpen(true);
                    }}
                    disabled={undoingBatch || loadingPreview || reconciling}
                    title={`Undo reconcile batch applied at ${payload.latestReconcileBatch.createdAt}`}
                    className="inline-flex items-center gap-1 px-3 py-2 rounded-sm border border-light-outline-variant bg-white text-light-primary hover:bg-light-surface-container-low font-label text-label-md cursor-pointer disabled:opacity-60"
                  >
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                      undo
                    </span>
                    <span>Undo Last Reconcile</span>
                  </button>
                )}
              </>
            )}
          </div>

          {payload && (
            <div className="flex flex-wrap items-center gap-2 font-label text-label-sm">
              <span className="px-2.5 py-1 rounded-xs bg-light-primary text-light-on-primary tabular-nums">
                Regular: {payload.summary.regularCount}
              </span>
              <span className="px-2.5 py-1 rounded-xs bg-light-tertiary-container text-light-on-tertiary-container tabular-nums">
                Supplementary: {payload.summary.arrearsCount}
              </span>
              {(payload.summary.needsAttentionCount ?? 0) > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-amber-100 text-amber-950 border border-amber-300 tabular-nums">
                  Needs Attention: {payload.summary.needsAttentionCount}
                </span>
              )}
              {(payload.summary.overpaidCount ?? 0) > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-amber-100 text-amber-950 border border-amber-400 tabular-nums">
                  Unallocated / Overpaid: {payload.summary.overpaidCount}
                </span>
              )}
              {(payload.summary.ackConflictCount ?? 0) > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-red-100 text-red-950 border border-red-300 tabular-nums">
                  Issued Ack Conflicts: {payload.summary.ackConflictCount}
                </span>
              )}
              {(payload.summary.voidedAckMissingPaymentCount ?? 0) > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-red-100 text-red-950 border border-red-400 tabular-nums">
                  Voided Ack - Payment Missing: {payload.summary.voidedAckMissingPaymentCount}
                </span>
              )}
              {(payload.summary.outOfWindowMatchCount ?? 0) > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-amber-50 text-amber-950 border border-amber-400 tabular-nums">
                  Out-of-Window Matches: {payload.summary.outOfWindowMatchCount}
                </span>
              )}
              {(payload.summary.allocationNeedsConfirmationCount ?? 0) > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-amber-100 text-amber-950 border border-amber-400 tabular-nums">
                  Needs Confirmation: {payload.summary.allocationNeedsConfirmationCount}
                </span>
              )}
              {(payload.summary.surplusSuggestionCount ?? 0) > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-indigo-50 text-indigo-950 border border-indigo-300 tabular-nums">
                  Surplus Suggestions: {payload.summary.surplusSuggestionCount}
                </span>
              )}
              {(payload.summary.autoIssueBlockedCount ?? 0) > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-amber-50 text-amber-950 border border-amber-400 tabular-nums">
                  Auto-Issue Blocked: {payload.summary.autoIssueBlockedCount}
                </span>
              )}
              {(payload.summary.acknowledgementCount ?? 0) > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-emerald-50 text-emerald-900 border border-emerald-300 tabular-nums">
                  Issued Acks: {payload.summary.acknowledgementCount}
                </span>
              )}
              {(payload.summary.needsVerificationCount ?? 0) > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-amber-50 text-amber-900 border border-amber-300 tabular-nums">
                  Verify Optional: {payload.summary.needsVerificationCount}
                </span>
              )}
              {payload.summary.missingOptionalCount > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-amber-100 text-amber-900 border border-amber-300 tabular-nums">
                  {payload.summary.missingOptionalCount} missing optional choice
                </span>
              )}
            </div>
          )}
        </div>

        {/* Sub-tabs, Filters & Expand/Collapse */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-light-outline-variant">
          <div className="inline-flex rounded-sm border border-light-outline-variant bg-light-surface-container-low p-0.5">
            <button
              type="button"
              onClick={() => {
                updateCandidateQuery(
                  { tab: undefined, status: undefined },
                  { resetPages: true },
                );
              }}
              className={`px-3.5 py-1.5 rounded-xs font-label text-label-md cursor-pointer ${
                kindTab === 'Regular'
                  ? 'bg-light-primary text-light-on-primary'
                  : 'text-light-on-surface-variant hover:text-light-on-surface'
              }`}
            >
              Regular Candidates ({payload?.summary.regularCount ?? 0})
            </button>
            <button
              type="button"
              onClick={() => {
                updateCandidateQuery(
                  { tab: 'supp', status: undefined },
                  { resetPages: true },
                );
              }}
              className={`px-3.5 py-1.5 rounded-xs font-label text-label-md cursor-pointer ${
                kindTab === 'Supplementary'
                  ? 'bg-light-primary text-light-on-primary'
                  : 'text-light-on-surface-variant hover:text-light-on-surface'
              }`}
            >
              Supplementary Candidates ({payload?.summary.arrearsCount ?? 0})
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={programmeFilter}
              onChange={(e) => {
                const v = e.target.value;
                updateCandidateQuery(
                  { prog: v === 'ALL' ? undefined : v, batch: undefined },
                  { resetPages: true },
                );
              }}
              className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
            >
              <option value="ALL">All Programmes</option>
              <option value="BALLB">B.A. LL.B. (5-Year)</option>
              <option value="LLB">LL.B. (3-Year)</option>
            </select>

            <select
              value={batchFilter}
              onChange={(e) => {
                const v = e.target.value;
                updateCandidateQuery(
                  { batch: v === 'ALL' ? undefined : v },
                  { resetPages: true },
                );
              }}
              className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
            >
              <option value="ALL">All Batches</option>
              {batchOptions.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>

            {/* Status dropdown with EXACTLY 4 options */}
            <select
              value={statusFilter}
              onChange={(e) => {
                const v = e.target.value;
                updateCandidateQuery(
                  { status: v === 'ALL' ? undefined : v },
                  { resetPages: true },
                );
              }}
              aria-label="Filter by payment status"
              className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
            >
              <option value="ALL">All Statuses</option>
              <option value="PAID">Paid</option>
              <option value="NOT_PAID">Not Paid</option>
              <option value="ACKNOWLEDGED">Acknowledgement Generated</option>
            </select>

            {/* Attention Filter */}
            <select
              value={attentionFilter}
              onChange={(e) => {
                const v = e.target.value;
                updateCandidateQuery(
                  { show: v === 'ALL' ? undefined : v },
                  { resetPages: true },
                );
              }}
              aria-label="Filter by attention status"
              className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
            >
              <option value="ALL">Show: All Candidates</option>
              <option value="NEEDS_ATTENTION">Show: Needs Attention</option>
              <option value="ALLOCATION_NEEDS_CONFIRMATION">
                Allocation Needs Confirmation
              </option>
              <option value="SURPLUS_SUGGESTION">
                Cross-Type Surplus Suggestion
              </option>
              <option value="AUTO_ISSUE_BLOCKED">
                Auto-Issue Blocked
              </option>
              <option value="UNALLOCATED_OVERPAID">Unallocated / Overpaid</option>
              <option value="ACK_CONFLICT">Issued Ack Conflict</option>
              <option value="ACK_VOIDED_PAYMENT_MISSING">
                Acknowledgement voided - payment missing
              </option>
              <option value="REGULAR_PAID_SUPP_PENDING">
                Regular Paid / Supplementary Pending
              </option>
              <option value="SUPP_PAID_REGULAR_PENDING">
                Supplementary Paid / Regular Pending
              </option>
              <option value="NEEDS_VERIFICATION">
                Needs Optional Verification (Please verify)
              </option>
            </select>

            <input
              type="search"
              value={searchInput}
              onChange={(e) => {
                const raw = e.target.value;
                setSearchInput(raw);
                updateCandidateQuery(
                  { q: raw.trim() || undefined },
                  { resetPages: true },
                );
              }}
              placeholder="Search name, reg no, paper..."
              className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm w-56"
            />

            {(kindTab !== 'Regular' ||
              programmeFilter !== 'ALL' ||
              batchFilter !== 'ALL' ||
              statusFilter !== 'ALL' ||
              attentionFilter !== 'ALL' ||
              search.trim() !== '' ||
              Object.keys(semesterPages).length > 0) && (
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  resetRouteFilters(
                    'exams/candidates',
                    qObj.notif ? { notif: qObj.notif } : undefined,
                  );
                }}
                className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-label text-label-sm text-light-primary hover:bg-light-surface-container-low cursor-pointer"
              >
                Reset filters
              </button>
            )}

            {groupedHierarchy.length > 0 && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={handleExpandAll}
                  className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-low font-label text-label-sm text-light-primary cursor-pointer"
                >
                  Expand All
                </button>
                <button
                  type="button"
                  onClick={handleCollapseAll}
                  className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-label text-label-sm text-light-on-surface-variant cursor-pointer"
                >
                  Collapse All
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Manual Arrear Addition Lookup when viewing Supplementary */}
        {kindTab === 'Supplementary' && canEdit && activeNotifId && (
          <div className="pt-2 border-t border-light-outline-variant flex flex-wrap items-center gap-2">
            <span className="font-label text-label-sm text-light-on-surface-variant">
              Add manual arrear to any active student:
            </span>
            <input
              type="text"
              value={extraStuQuery}
              onChange={(e) => setExtraStuQuery(e.target.value)}
              placeholder="Type Reg No or Name..."
              className="px-2.5 py-1 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm w-64"
            />
            {extraStudentsSuggestions.map((stu) => (
              <button
                key={stu.id}
                type="button"
                onClick={() => {
                  openAddArrearForStudent({
                    studentId: stu.id,
                    studentName: stu.fullName,
                    regNo: stu.regNo,
                    courseKey: stu.course.includes('5') ? 'BALLB' : 'LLB',
                  });
                  setExtraStuQuery('');
                }}
                className="px-2.5 py-1 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-label text-label-sm text-light-primary hover:bg-light-tertiary-container/30 cursor-pointer"
              >
                + {stu.regNo || stu.admissionNo || 'Register No pending'} · {stu.fullName}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Missing Apply From Warning Banner */}
      {payload &&
        (payload.missingApplyFromWarning ||
          !payload.notification.applyFrom ||
          !payload.notification.paymentWindow?.isConfigured) && (
          <div
            role="alert"
            className="px-4 py-3 rounded-sm bg-amber-50 border border-amber-400 text-amber-950 flex flex-wrap items-center justify-between gap-3"
          >
            <div className="flex items-center gap-2.5">
              <span className="material-symbols-outlined text-[20px] text-amber-800 shrink-0" aria-hidden="true">
                warning
              </span>
              <div className="font-body text-body-sm">
                <strong className="font-label">Set Apply From to enable payment matching.</strong>{' '}
                Without an Apply From date on this notification, incoming and synced receipts are not matched automatically.
              </div>
            </div>
            <button
              type="button"
              onClick={onNavigateToNotifications}
              className="px-3 py-1.5 rounded-sm bg-amber-200 hover:bg-amber-300 text-amber-950 border border-amber-400 font-label text-label-sm cursor-pointer shrink-0"
            >
              Configure Apply From
            </button>
          </div>
        )}

      {/* Missing Regular Semesters Hint (when batches are still at previous semester due to pending results) */}
      {missingRegularSemestersHint && (
        <div
          role="status"
          className="px-4 py-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant text-light-on-surface flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <span
              className="material-symbols-outlined text-[20px] text-light-primary shrink-0 mt-0.5"
              aria-hidden="true"
            >
              info
            </span>
            <div className="font-body text-body-sm">
              <strong className="font-label text-light-primary">
                Some notification semesters currently have 0 Regular candidates:
              </strong>{' '}
              {missingRegularSemestersHint
                .map(
                  (m) =>
                    `${m.programmeLabel} Sem ${m.semester} (${m.behindBatches
                      .map((b) => `Batch ${b.batch} is at Sem ${b.currentSemester}`)
                      .join(', ')})`,
                )
                .join(' · ')}
              . Update those batch semesters in{' '}
              <strong className="font-label">Notifications → Batch Semesters</strong> if prior
              semester results are still pending.
            </div>
          </div>
          <button
            type="button"
            onClick={onNavigateToNotifications}
            className="px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer shrink-0"
          >
            Manage Batch Semesters
          </button>
        </div>
      )}

      {/* Permanent Needs Attention: Issued Ack conflicts & Payment cleanup report */}
      {(cleanupReport?.hasImpact || ackConflictCandidates.length > 0) && (
        <div className="flex flex-col gap-2">
          {ackConflictCandidates.length > 0 && (
            <div
              role="alert"
              className="px-4 py-3 rounded-sm bg-red-50 border border-red-300 text-red-950 flex flex-col gap-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-label text-label-md text-red-950">
                  <span className="material-symbols-outlined text-[19px] text-red-800" aria-hidden="true">
                    gpp_maybe
                  </span>
                  <span>
                    Needs Attention: Issued acknowledgement affected by payment cleanup ({ackConflictCandidates.length})
                  </span>
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {ackConflictCandidates.map((c) => (
                  <button
                    key={c.studentId}
                    type="button"
                    onClick={() => handleOpenDrawer(c.studentId, 'details')}
                    className="px-2.5 py-1 rounded-xs bg-white border border-red-300 text-red-950 hover:bg-red-100 font-label text-label-sm cursor-pointer"
                  >
                    {c.regNo || 'Register No pending'} · {c.fullName}
                    {c.acknowledgement ? ` (${c.acknowledgement.acknowledgementNo})` : ''}
                  </button>
                ))}
              </div>
            </div>
          )}

          {cleanupReport?.hasImpact && (
            <div className="px-4 py-3 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="material-symbols-outlined text-[20px] text-light-primary shrink-0" aria-hidden="true">
                  summarize
                </span>
                <div className="font-body text-body-sm text-light-on-surface">
                  <strong className="font-label text-light-primary">Payment cleanup report</strong>{' '}
                  ·{' '}
                  <span className="tabular-nums">
                    {cleanupReport.receiptsHistoricalCount} receipt(s) set Historical,{' '}
                    {cleanupReport.studentsChangedCount} student(s) changed status
                    {cleanupReport.issuedAckConflicts.length > 0
                      ? `, ${cleanupReport.issuedAckConflicts.length} Issued Ack conflict(s)`
                      : ''}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setLocalCleanupModalOpen(true)}
                  className="px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer"
                >
                  View report
                </button>
                <button
                  type="button"
                  disabled={exportingCleanupCsv}
                  onClick={() => void handleExportCleanupCsv()}
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-low text-light-primary font-label text-label-sm cursor-pointer disabled:opacity-60"
                >
                  {exportingCleanupCsv ? 'Exporting...' : 'Export CSV'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {loadError && (
        <div
          role="alert"
          className="px-4 py-3 rounded-sm bg-light-error-container text-light-on-error-container font-body text-body-md"
        >
          {loadError}
        </div>
      )}

      {/* 3-Level Collapsible Hierarchy: Programme -> Batch -> Semester */}
      {groupedHierarchy.length === 0 && !loading ? (
        <div className="p-8 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-center font-body text-body-md text-light-on-surface-variant">
          No {kindTab.toLowerCase()} candidates match the selected notification and filters.
        </div>
      ) : (
        groupedHierarchy.map((progGroup) => {
          const progOpen = isGroupOpen(progGroup.key);
          return (
            <section
              key={progGroup.key}
              className="rounded-sm bg-light-surface-container-lowest border border-light-outline-variant overflow-hidden"
            >
              {/* Level 1: Programme Header */}
              <button
                type="button"
                aria-expanded={progOpen}
                onClick={() => toggleGroupKey(progGroup.key)}
                className="w-full px-3.5 py-2.5 bg-light-primary text-light-on-primary flex flex-wrap items-center justify-between gap-2 text-left cursor-pointer"
              >
                <span className="inline-flex items-center gap-2 font-title text-title-sm">
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                    {progOpen ? 'expand_more' : 'chevron_right'}
                  </span>
                  <span>{progGroup.programmeLabel}</span>
                </span>
                <span className="font-label text-label-sm tabular-nums flex flex-wrap items-center gap-3">
                  <span>{progGroup.totalCount} total</span>
                  <span>Paid: {progGroup.paidCount}</span>
                  <span>Not Paid: {progGroup.notPaidCount}</span>
                </span>
              </button>

              {progOpen && (
                <div className="p-3 flex flex-col gap-3">
                  {progGroup.batches.map((batchGroup) => {
                    const batchOpen = isGroupOpen(batchGroup.key);
                    return (
                      <div
                        key={batchGroup.key}
                        className="rounded-sm border border-light-outline-variant overflow-hidden"
                      >
                        {/* Level 2: Batch Header */}
                        <button
                          type="button"
                          aria-expanded={batchOpen}
                          onClick={() => toggleGroupKey(batchGroup.key)}
                          className="w-full px-3.5 py-2 bg-light-surface-container-low border-b border-light-outline-variant flex flex-wrap items-center justify-between gap-2 text-left cursor-pointer"
                        >
                          <span className="inline-flex items-center gap-1.5 font-label text-label-lg text-light-primary">
                            <span
                              className="material-symbols-outlined text-[17px]"
                              aria-hidden="true"
                            >
                              {batchOpen ? 'expand_more' : 'chevron_right'}
                            </span>
                            <span>Batch {batchGroup.batch}</span>
                          </span>
                          <span className="font-label text-label-sm text-light-on-surface-variant tabular-nums flex flex-wrap items-center gap-3">
                            <span>{batchGroup.totalCount} entries</span>
                            <span className="text-emerald-800">Paid: {batchGroup.paidCount}</span>
                            <span className="text-amber-900">
                              Not Paid: {batchGroup.notPaidCount}
                            </span>
                          </span>
                        </button>

                        {batchOpen && (
                          <div className="divide-y divide-light-outline-variant">
                            {batchGroup.semesters.map((semGroup) => {
                              const semOpen = isGroupOpen(semGroup.key);
                              const totalPages = Math.max(
                                1,
                                Math.ceil(semGroup.items.length / PAGE_SIZE),
                              );
                              const currentPage = Math.min(
                                semesterPages[semGroup.key] || 1,
                                totalPages,
                              );
                              const startIdx = (currentPage - 1) * PAGE_SIZE;
                              const pageItems = semGroup.items.slice(
                                startIdx,
                                startIdx + PAGE_SIZE,
                              );

                              return (
                                <div key={semGroup.key}>
                                  {/* Level 3: Semester Header */}
                                  <button
                                    type="button"
                                    aria-expanded={semOpen}
                                    onClick={() => toggleGroupKey(semGroup.key)}
                                    className="w-full px-4 py-2 bg-white hover:bg-light-surface-container-low/50 flex flex-wrap items-center justify-between gap-2 text-left cursor-pointer"
                                  >
                                    <span className="inline-flex items-center gap-1.5 font-label text-label-md text-light-on-surface">
                                      <span
                                        className="material-symbols-outlined text-[16px] text-light-primary"
                                        aria-hidden="true"
                                      >
                                        {semOpen ? 'expand_more' : 'chevron_right'}
                                      </span>
                                      <span>
                                        {semGroup.semester > 0
                                          ? `Semester ${semGroup.semester}`
                                          : 'Semester Unassigned'}
                                      </span>
                                    </span>
                                    <span className="font-label text-label-sm text-light-on-surface-variant tabular-nums flex flex-wrap items-center gap-3">
                                      <span>{semGroup.items.length} candidates</span>
                                      <span className="text-emerald-800">
                                        Paid: {semGroup.paidCount}
                                      </span>
                                      <span className="text-amber-900">
                                        Not Paid: {semGroup.notPaidCount}
                                      </span>
                                    </span>
                                  </button>

                                  {semOpen && (
                                    <div className="border-t border-light-outline-variant">
                                      <div className="overflow-x-auto">
                                        <table className="w-full text-left border-collapse">
                                          <thead className="bg-light-surface-container-low/50 border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant uppercase">
                                            <tr>
                                              <th className="px-3 py-2">Student</th>
                                              <th className="px-3 py-2">Semester</th>
                                              <th className="px-3 py-2">
                                                {kindTab === 'Regular'
                                                  ? 'Subjects & Optionals'
                                                  : 'Supplementary Arrears (Tick papers to pay now)'}
                                              </th>
                                              <th className="px-3 py-2 text-right">Fee Due</th>
                                              <th className="px-3 py-2 text-right">Fee Paid</th>
                                              <th className="px-3 py-2">Status</th>
                                              <th className="px-3 py-2 text-right">Actions</th>
                                            </tr>
                                          </thead>
                                          <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                                            {pageItems.map((c) => {
                                              const comb = combinedByStudentId.get(c.studentId);
                                              const isPartial =
                                                c.registrationStatus === 'Partially Paid' ||
                                                (c.feePaid > 0 &&
                                                  c.feeDue !== null &&
                                                  c.feePaid < c.feeDue);
                                              const crossSummary =
                                                kindTab === 'Regular'
                                                  ? c.alsoSupplementarySummary
                                                  : c.alsoRegularSummary;
                                              return (
                                                <tr
                                                  key={`${c.studentId}-${c.kind}-${c.regularSemester ?? 0}`}
                                                  data-nav-row-id={c.studentId}
                                                  onClick={(e) => {
                                                    const target = e.target as HTMLElement | null;
                                                    if (target?.closest('button, a, input, select, label')) {
                                                      return;
                                                    }
                                                    handleOpenDrawer(c.studentId, 'details');
                                                  }}
                                                  className="align-top hover:bg-light-surface-container-low/40 cursor-pointer"
                                                >
                                                  <td className="px-3 py-2.5 min-w-[215px]">
                                                    <div className="flex flex-wrap items-center gap-1.5">
                                                      <button
                                                        type="button"
                                                        onClick={(e) => {
                                                          e.stopPropagation();
                                                          navigate('student-details', {
                                                            studentId: c.studentId,
                                                            rowId: c.studentId,
                                                            openGroups: Array.from(openKeys),
                                                            peerStudentIds: filteredList.map(
                                                              (item) => item.studentId,
                                                            ),
                                                          });
                                                        }}
                                                        className="font-label text-label-md text-light-primary hover:underline text-left cursor-pointer"
                                                      >
                                                        {c.fullName}
                                                      </button>
                                                      {c.isLastChance && (
                                                        <span
                                                          title={
                                                            c.lastChanceNote ||
                                                            'Last chance attempt'
                                                          }
                                                          className="px-1.5 py-0.5 rounded-xs bg-amber-100 text-amber-900 border border-amber-300 font-label text-[11px]"
                                                        >
                                                          Last chance
                                                        </span>
                                                      )}
                                                    </div>
                                                    <div className="font-mono text-label-sm text-light-on-surface-variant flex flex-wrap items-center gap-1.5">
                                                      {c.regNo ? (
                                                        <span>{c.regNo}</span>
                                                      ) : (
                                                        <>
                                                          {c.admissionNo && (
                                                            <span>{c.admissionNo}</span>
                                                          )}
                                                          <span className="inline-flex items-center px-1.5 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label text-[11px]">
                                                            Register No pending
                                                          </span>
                                                        </>
                                                      )}
                                                    </div>
                                                    <div className="text-label-sm text-light-on-surface-variant">
                                                      {c.studentStatus}
                                                    </div>
                                                    {crossSummary && (
                                                      <div className="mt-1 inline-block px-1.5 py-0.5 rounded-xs bg-light-tertiary-container/40 border border-light-tertiary/50 text-light-primary font-label text-[11px]">
                                                        {crossSummary}
                                                      </div>
                                                    )}
                                                  </td>

                                                  <td className="px-3 py-2.5 whitespace-nowrap">
                                                    {kindTab === 'Regular' ? (
                                                      <div className="flex flex-col gap-1">
                                                        <span className="font-label text-label-md text-light-on-surface tabular-nums">
                                                          Sem{' '}
                                                          {c.regularSemester ?? c.effectiveSemester}
                                                        </span>
                                                        {c.semesterOverridden && (
                                                          <span className="px-1.5 py-0.5 rounded-xs bg-amber-100 text-amber-900 font-label text-label-sm">
                                                            Manual (Auto:{' '}
                                                            {c.batchCurrentSemester ?? '—'})
                                                          </span>
                                                        )}
                                                        {canEdit && (
                                                          <div className="flex items-center gap-1">
                                                            <button
                                                              type="button"
                                                              onClick={(e) => {
                                                                e.stopPropagation();
                                                                openOverride(c);
                                                              }}
                                                              className="text-label-sm font-label text-light-primary underline cursor-pointer"
                                                            >
                                                              Override
                                                            </button>
                                                            {c.semesterOverridden && (
                                                              <button
                                                                type="button"
                                                                onClick={(e) => {
                                                                  e.stopPropagation();
                                                                  void handleClearOverride(c);
                                                                }}
                                                                className="text-label-sm font-label text-red-700 underline cursor-pointer"
                                                              >
                                                                Reset
                                                              </button>
                                                            )}
                                                          </div>
                                                        )}
                                                      </div>
                                                    ) : (
                                                      <span className="font-label text-label-sm text-light-on-surface-variant tabular-nums">
                                                        {c.selectedPaperCodes.length} /{' '}
                                                        {c.papers.length} selected
                                                      </span>
                                                    )}
                                                  </td>

                                                  <td className="px-3 py-2.5 min-w-[330px]">
                                                    <div className="flex flex-col gap-1.5">
                                                      {c.papers.map((p) => {
                                                        const isChecked = p.selected !== false;
                                                        return (
                                                          <div
                                                            key={`${p.semester}-${p.paperCode}`}
                                                            className={`flex flex-wrap items-center justify-between gap-2 px-2 py-1 rounded-xs border ${
                                                              isChecked
                                                                ? 'bg-light-surface-container-low border-light-outline-variant/60'
                                                                : 'bg-slate-50 border-slate-200 opacity-70'
                                                            }`}
                                                          >
                                                            <div className="flex items-center gap-2 min-w-0">
                                                              {kindTab === 'Supplementary' &&
                                                                canAddOrEdit && (
                                                                  <input
                                                                    type="checkbox"
                                                                    checked={isChecked}
                                                                    disabled={
                                                                      savingSelStuId === c.studentId
                                                                    }
                                                                    aria-label={`Select ${p.paperCode} for supplementary fee`}
                                                                    onClick={(e) => e.stopPropagation()}
                                                                    onChange={() =>
                                                                      void handleToggleSupplementaryPaper(
                                                                        c,
                                                                        p.paperCode,
                                                                        p.paperName,
                                                                        isChecked,
                                                                      )
                                                                    }
                                                                  />
                                                                )}
                                                              <div className="min-w-0">
                                                                <span className="font-mono text-label-sm text-light-primary mr-1.5">
                                                                  {p.paperCode}
                                                                </span>
                                                                <span className="text-light-on-surface">
                                                                  {p.paperName}
                                                                </span>
                                                                <span className="ml-1.5 text-label-sm text-light-on-surface-variant">
                                                                  (S{p.semester}
                                                                  {p.paperType ===
                                                                  'seminar_clinical'
                                                                    ? ' · Seminar Flat'
                                                                    : ''}
                                                                  {p.resultStatus
                                                                    ? ` · ${p.resultStatus}`
                                                                    : ''}
                                                                  {p.attempts
                                                                    ? ` · Att ${p.attempts}`
                                                                    : ''}
                                                                  {p.manualAction === 'add'
                                                                    ? ' · Manual add'
                                                                    : ''}
                                                                  )
                                                                </span>
                                                                {p.paperType === 'optional' && (
                                                                  <span
                                                                    className={`ml-1.5 px-1.5 py-0.5 rounded-xs border font-label text-[10px] ${
                                                                      p.needsVerification
                                                                        ? 'bg-amber-100 text-amber-950 border-amber-400'
                                                                        : p.optionalResolutionSource ===
                                                                            'student_exception'
                                                                          ? 'bg-amber-50 text-amber-900 border-amber-300'
                                                                          : 'bg-light-primary/10 text-light-primary border-light-primary/30'
                                                                    }`}
                                                                    title={
                                                                      p.verificationNote ||
                                                                      p.manualReason ||
                                                                      p.optionalResolutionSource
                                                                    }
                                                                  >
                                                                    {p.needsVerification
                                                                      ? 'Please verify'
                                                                      : p.optionalResolutionSource ===
                                                                          'student_exception'
                                                                        ? 'Exception'
                                                                        : 'Optional'}
                                                                  </span>
                                                                )}
                                                                {!isChecked && p.untickReason && (
                                                                  <div className="text-[11px] text-amber-900">
                                                                    Excluded: {p.untickReason}
                                                                  </div>
                                                                )}
                                                              </div>
                                                            </div>
                                                            <div className="flex items-center gap-2 shrink-0">
                                                              {kindTab === 'Regular' &&
                                                                canAddOrEdit &&
                                                                p.paperType === 'optional' && (
                                                                  <button
                                                                    type="button"
                                                                    onClick={(e) => {
                                                                      e.stopPropagation();
                                                                      openExceptionModalForPaper(
                                                                        c,
                                                                        p.semester,
                                                                        p.optionalGroup,
                                                                        p.paperCode,
                                                                      );
                                                                    }}
                                                                    className="text-label-sm font-label text-light-primary hover:underline cursor-pointer"
                                                                  >
                                                                    Change (Exception)
                                                                  </button>
                                                                )}
                                                              {kindTab === 'Supplementary' &&
                                                                canEdit && (
                                                                  <button
                                                                    type="button"
                                                                    onClick={(e) => {
                                                                      e.stopPropagation();
                                                                      void handleRemoveOrRevertPaper(
                                                                        c,
                                                                        p.semester,
                                                                        p.paperCode,
                                                                        p.paperName,
                                                                        p.manualAdjustmentId,
                                                                      );
                                                                    }}
                                                                    className="text-label-sm font-label text-red-700 hover:underline cursor-pointer"
                                                                  >
                                                                    {p.manualAdjustmentId
                                                                      ? 'Revert'
                                                                      : 'Remove'}
                                                                  </button>
                                                                )}
                                                            </div>
                                                          </div>
                                                        );
                                                      })}

                                                      {c.missingOptionalGroups.map((grp) => (
                                                        <div
                                                          key={grp.optionalGroup}
                                                          className="p-2 rounded-xs bg-amber-50 border border-amber-300 flex flex-wrap items-center justify-between gap-2"
                                                        >
                                                          <span className="font-label text-label-sm text-amber-900">
                                                            Optional Paper Required (Sem{' '}
                                                            {grp.semester}):
                                                          </span>
                                                          <select
                                                            defaultValue=""
                                                            disabled={!canAddOrEdit}
                                                            onClick={(e) => e.stopPropagation()}
                                                            onChange={(e) =>
                                                              void handleSelectOptional(
                                                                c,
                                                                grp.semester,
                                                                e.target.value,
                                                              )
                                                            }
                                                            className="px-2 py-1 rounded-xs border border-amber-400 bg-white font-body text-body-sm"
                                                          >
                                                            <option value="" disabled>
                                                              Choose optional paper...
                                                            </option>
                                                            {grp.options.map((opt) => (
                                                              <option
                                                                key={opt.paperCode}
                                                                value={opt.paperCode}
                                                              >
                                                                {opt.paperCode} — {opt.paperName}
                                                              </option>
                                                            ))}
                                                          </select>
                                                        </div>
                                                      ))}

                                                      {kindTab === 'Supplementary' && canEdit && (
                                                        <div>
                                                          <button
                                                            type="button"
                                                            onClick={(e) => {
                                                              e.stopPropagation();
                                                              openAddArrearForStudent({
                                                                studentId: c.studentId,
                                                                studentName: c.fullName,
                                                                regNo: c.regNo,
                                                                courseKey: c.courseKey,
                                                              });
                                                            }}
                                                            className="text-label-sm font-label text-light-primary hover:underline cursor-pointer"
                                                          >
                                                            + Add Arrear Paper
                                                          </button>
                                                        </div>
                                                      )}
                                                    </div>
                                                  </td>

                                                  <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                                                    <div className="font-label text-label-md text-light-primary">
                                                      {formatInr(c.feeDue)}
                                                    </div>
                                                    {c.combinedFeeDue !== undefined &&
                                                      c.combinedFeeDue !== c.feeDue && (
                                                        <div className="text-[11px] font-body text-light-on-surface-variant">
                                                          Combined: {formatInr(c.combinedFeeDue)}
                                                        </div>
                                                      )}
                                                    {c.semesterBreakdown &&
                                                      c.semesterBreakdown.length > 0 && (
                                                        <div className="flex flex-col items-end gap-0.5 mt-1">
                                                          {c.semesterBreakdown.map((b) => (
                                                            <span
                                                              key={b.semester}
                                                              className="text-[11px] font-body text-light-on-surface-variant"
                                                            >
                                                              S{b.semester}:{' '}
                                                              {b.appliedRule === 'seminar_flat'
                                                                ? 'Seminar flat'
                                                                : `${b.paperCount} paper${b.paperCount === 1 ? '' : 's'}`}{' '}
                                                              ({formatInr(b.fee)})
                                                            </span>
                                                          ))}
                                                        </div>
                                                      )}
                                                  </td>

                                                  <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap font-label text-label-md">
                                                    {formatInr(c.feePaid)}
                                                    {c.combinedFeePaid !== undefined &&
                                                      c.combinedFeePaid !== c.feePaid && (
                                                        <div className="text-[11px] font-body text-light-on-surface-variant font-normal">
                                                          Combined: {formatInr(c.combinedFeePaid)}
                                                        </div>
                                                      )}
                                                    {c.transactionIds.length > 0 && (
                                                      <div className="font-mono text-label-sm text-light-on-surface-variant font-normal">
                                                        {c.transactionIds.join(', ')}
                                                      </div>
                                                    )}
                                                  </td>

                                                  <td className="px-3 py-2.5 whitespace-nowrap">
                                                    <div className="flex flex-col items-start gap-1">
                                                      <button
                                                        type="button"
                                                        onClick={(e) => {
                                                          e.stopPropagation();
                                                          handleOpenDrawer(c.studentId, 'why');
                                                        }}
                                                        title="Click to inspect why this payment status applies"
                                                        className={`px-2 py-0.5 rounded-xs border font-label text-label-sm cursor-pointer hover:underline ${
                                                          c.combinedDisplayStatus === 'Paid' ||
                                                          c.combinedDisplayStatus ===
                                                            'Acknowledged' ||
                                                          (!c.combinedDisplayStatus &&
                                                            (c.registrationStatus === 'Paid' ||
                                                              c.registrationStatus ===
                                                                'Acknowledged'))
                                                            ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                                            : isPartial || c.pendingBadge
                                                              ? 'bg-amber-50 text-amber-900 border-amber-300'
                                                              : 'bg-light-surface-container-low text-light-on-surface border-light-outline-variant'
                                                        }`}
                                                      >
                                                        {c.combinedDisplayStatus ||
                                                          c.registrationStatus}
                                                      </button>
                                                      {c.pendingBadge && (
                                                        <span className="px-1.5 py-0.5 rounded-xs bg-amber-100 text-amber-950 border border-amber-300 font-label text-[11px]">
                                                          {c.pendingBadge}
                                                        </span>
                                                      )}
                                                      {!c.pendingBadge && isPartial && (
                                                        <span className="px-1.5 py-0.5 rounded-xs bg-amber-100 text-amber-900 border border-amber-300 font-label text-[11px]">
                                                          Partial
                                                        </span>
                                                      )}
                                                      {(c.hasOverpaymentWarning ||
                                                        (comb?.unallocatedSurplusAmount ?? 0) >
                                                          0) && (
                                                        <span
                                                          title="In-window receipt balance exceeds allocated fee due; check Fee Counter Ledger."
                                                          className="px-1.5 py-0.5 rounded-xs bg-amber-100 text-amber-950 border border-amber-400 font-label text-[11px]"
                                                        >
                                                          Unallocated / Overpaid (
                                                          {formatInr(
                                                            c.unallocatedSurplusAmount ??
                                                              comb?.unallocatedSurplusAmount ??
                                                              0,
                                                          )}
                                                          )
                                                        </span>
                                                      )}
                                                      {(c.hasAckConflict || comb?.hasAckConflict) && (
                                                        <span
                                                          title={
                                                            c.ackConflictReason ||
                                                            comb?.ackConflictReason ||
                                                            'Issued acknowledgement blocks automatic payment or fee adjustment.'
                                                          }
                                                          className="px-1.5 py-0.5 rounded-xs bg-red-100 text-red-950 border border-red-300 font-label text-[11px]"
                                                        >
                                                          Issued Ack Conflict
                                                        </span>
                                                      )}
                                                      {(c.hasOutOfWindowMatch ||
                                                        comb?.hasOutOfWindowMatch) && (
                                                        <span
                                                          title="Receipt allocation is outside the notification payment window. Run Reconcile Fee Receipts to review."
                                                          className="px-1.5 py-0.5 rounded-xs bg-amber-50 text-amber-950 border border-amber-400 font-label text-[11px]"
                                                        >
                                                          Out-of-Window Match
                                                        </span>
                                                      )}
                                                      {(c.hasVoidedAckMissingPayment ||
                                                        comb?.hasVoidedAckMissingPayment) && (
                                                        <span
                                                          title={
                                                            comb?.voidedAcknowledgement?.voidReason ||
                                                            'Previous Issued acknowledgement was voided due to deleted/missing payment.'
                                                          }
                                                          className="px-1.5 py-0.5 rounded-xs bg-red-100 text-red-950 border border-red-400 font-label text-[11px]"
                                                        >
                                                          Acknowledgement voided - payment missing
                                                        </span>
                                                      )}
                                                      {(c.hasAllocationConfirmationNeeded ||
                                                        comb?.hasAllocationConfirmationNeeded) && (
                                                        <span
                                                          title={
                                                            c.allocationMismatchReason ||
                                                            comb?.allocationMismatchReason ||
                                                            'Receipt semester allocation needs staff confirmation.'
                                                          }
                                                          className="px-1.5 py-0.5 rounded-xs bg-amber-100 text-amber-950 border border-amber-400 font-label text-[11px]"
                                                        >
                                                          Needs Confirmation
                                                        </span>
                                                      )}
                                                      {((comb?.crossTypeSurplusSuggestions?.length ?? 0) > 0 ||
                                                        (c.crossTypeSurplusSuggestions?.length ?? 0) > 0) && (
                                                        <span
                                                          title={
                                                            comb?.crossTypeSurplusSuggestions?.[0]?.message ||
                                                            c.crossTypeSurplusSuggestions?.[0]?.message ||
                                                            'Surplus receipt balance can be applied to another pending component.'
                                                          }
                                                          className="px-1.5 py-0.5 rounded-xs bg-indigo-50 text-indigo-950 border border-indigo-300 font-label text-[11px]"
                                                        >
                                                          Surplus Suggestion
                                                        </span>
                                                      )}
                                                      {(comb?.autoIssueBlockedReason ||
                                                        c.autoIssueBlockedReason) && (
                                                        <span
                                                          title={
                                                            comb?.autoIssueBlockedReason ||
                                                            c.autoIssueBlockedReason
                                                          }
                                                          className="px-1.5 py-0.5 rounded-xs bg-amber-50 text-amber-950 border border-amber-400 font-label text-[11px]"
                                                        >
                                                          Auto-Issue Blocked
                                                        </span>
                                                      )}
                                                      {!(comb?.acknowledgement) &&
                                                        !(comb?.autoIssueBlockedReason ||
                                                          c.autoIssueBlockedReason) &&
                                                        (comb?.readyToIssueReason ||
                                                          c.readyToIssueReason) && (
                                                          <span
                                                            title={
                                                              comb?.readyToIssueReason ||
                                                              c.readyToIssueReason
                                                            }
                                                            className="px-1.5 py-0.5 rounded-xs bg-emerald-50 text-emerald-900 border border-emerald-300 font-label text-[11px]"
                                                          >
                                                            Ready to Issue
                                                          </span>
                                                        )}
                                                    </div>
                                                  </td>

                                                  <td className="px-3 py-2.5 text-right whitespace-nowrap">
                                                    <div className="flex flex-col items-end gap-1">
                                                      <div className="flex items-center gap-1">
                                                        {comb?.acknowledgement ? (
                                                          <>
                                                            <button
                                                              type="button"
                                                              onClick={(e) => {
                                                                e.stopPropagation();
                                                                updateCandidateQuery(
                                                                  { ackId: comb.acknowledgement!.id },
                                                                  {
                                                                    push: true,
                                                                    highlightId: c.studentId,
                                                                    openGroups: Array.from(openKeys),
                                                                  },
                                                                );
                                                              }}
                                                              className="px-2 py-1 rounded-xs bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer"
                                                            >
                                                              Ack{' '}
                                                              {comb.acknowledgement.isPartial
                                                                ? '(Partial)'
                                                                : ''}
                                                            </button>
                                                            {canAddOrEdit && comb.acknowledgement.needsRegNoReissue && (
                                                              <button
                                                                type="button"
                                                                onClick={(e) => {
                                                                  e.stopPropagation();
                                                                  setReissueRegNoReason(
                                                                    'University Register Number allotted — updating acknowledgement',
                                                                  );
                                                                  setReissueRegNoModal({
                                                                    candidate: comb,
                                                                    ack: comb.acknowledgement!,
                                                                  });
                                                                }}
                                                                title={`Student now has Register No ${comb.acknowledgement.currentStudentRegNo || comb.regNo}`}
                                                                className="px-2 py-1 rounded-xs bg-amber-100 text-amber-950 border border-amber-400 font-label text-[11px] cursor-pointer"
                                                              >
                                                                Reissue Ack (With Reg No)
                                                              </button>
                                                            )}
                                                          </>
                                                        ) : (
                                                          canAddOrEdit &&
                                                          comb &&
                                                          (comb.overallStatus === 'Paid' ? (
                                                            comb.voidedAcknowledgement ? (
                                                              <button
                                                                type="button"
                                                                disabled={
                                                                  issuingAckStuId === c.studentId
                                                                }
                                                                onClick={(e) => {
                                                                  e.stopPropagation();
                                                                  void handleReissueAck(
                                                                    comb,
                                                                    comb.voidedAcknowledgement!.id,
                                                                  );
                                                                }}
                                                                className="px-2 py-1 rounded-xs bg-[#002147] text-[#c9a227] border border-[#c9a227] font-label text-label-sm cursor-pointer disabled:opacity-50"
                                                              >
                                                                {issuingAckStuId === c.studentId
                                                                  ? 'Reissuing...'
                                                                  : 'Reissue Ack'}
                                                              </button>
                                                            ) : (
                                                              <button
                                                                type="button"
                                                                disabled={
                                                                  issuingAckStuId === c.studentId
                                                                }
                                                                onClick={(e) => {
                                                                  e.stopPropagation();
                                                                  void handleIssueAckDirect(comb);
                                                                }}
                                                                className="px-2 py-1 rounded-xs bg-emerald-700 text-white font-label text-label-sm cursor-pointer disabled:opacity-50"
                                                              >
                                                                {issuingAckStuId === c.studentId
                                                                  ? 'Issuing...'
                                                                  : 'Issue Ack'}
                                                              </button>
                                                            )
                                                          ) : (
                                                            <button
                                                              type="button"
                                                              onClick={(e) => {
                                                                e.stopPropagation();
                                                                setPartialAckReason('');
                                                                setPartialAckModal(comb);
                                                              }}
                                                              className="px-2 py-1 rounded-xs bg-amber-100 text-amber-950 border border-amber-400 font-label text-label-sm cursor-pointer"
                                                            >
                                                              Issue Partial Ack
                                                            </button>
                                                          ))
                                                        )}
                                                        <button
                                                          type="button"
                                                          onClick={(e) => {
                                                            e.stopPropagation();
                                                            navigate('student-details', {
                                                              studentId: c.studentId,
                                                              rowId: c.studentId,
                                                              openGroups: Array.from(openKeys),
                                                              peerStudentIds: filteredList.map(
                                                                (item) => item.studentId,
                                                              ),
                                                            });
                                                          }}
                                                          className="px-2.5 py-1 rounded-xs border border-light-outline-variant font-label text-label-sm text-light-primary hover:bg-light-surface-container-low cursor-pointer"
                                                        >
                                                          Profile
                                                        </button>
                                                      </div>
                                                      {comb?.acknowledgement && (
                                                        <span className="font-mono text-[10px] text-light-on-surface-variant">
                                                          {comb.acknowledgement.acknowledgementNo}
                                                        </span>
                                                      )}
                                                      {!comb?.acknowledgement &&
                                                        comb?.voidedAcknowledgement && (
                                                          <span className="font-mono text-[10px] text-red-800">
                                                            Voided:{' '}
                                                            {
                                                              comb.voidedAcknowledgement
                                                                .acknowledgementNo
                                                            }
                                                          </span>
                                                        )}
                                                    </div>
                                                  </td>
                                                </tr>
                                              );
                                            })}
                                          </tbody>
                                        </table>
                                      </div>

                                      {/* Semester Pagination Controls (25 rows/page) */}
                                      {totalPages > 1 && (
                                        <div className="px-4 py-2 bg-light-surface-container-low border-t border-light-outline-variant flex items-center justify-between font-body text-body-sm">
                                          <span className="text-light-on-surface-variant tabular-nums">
                                            Showing {startIdx + 1}–
                                            {Math.min(startIdx + PAGE_SIZE, semGroup.items.length)}{' '}
                                            of {semGroup.items.length}
                                          </span>
                                          <div className="flex items-center gap-1.5">
                                            <button
                                              type="button"
                                              disabled={currentPage <= 1}
                                              onClick={() => {
                                                const nextMap = {
                                                  ...semesterPages,
                                                  [semGroup.key]: Math.max(1, currentPage - 1),
                                                };
                                                updateCandidateQuery({
                                                  sp: serializeSemPagesParam(nextMap),
                                                });
                                              }}
                                              className="px-2.5 py-1 rounded-xs border border-light-outline-variant bg-white font-label text-label-sm cursor-pointer disabled:opacity-50"
                                            >
                                              Previous
                                            </button>
                                            <span className="font-label text-label-sm text-light-primary tabular-nums px-1.5">
                                              Page {currentPage} / {totalPages}
                                            </span>
                                            <button
                                              type="button"
                                              disabled={currentPage >= totalPages}
                                              onClick={() => {
                                                const nextMap = {
                                                  ...semesterPages,
                                                  [semGroup.key]: Math.min(
                                                    totalPages,
                                                    currentPage + 1,
                                                  ),
                                                };
                                                updateCandidateQuery({
                                                  sp: serializeSemPagesParam(nextMap),
                                                });
                                              }}
                                              className="px-2.5 py-1 rounded-xs border border-light-outline-variant bg-white font-label text-label-sm cursor-pointer disabled:opacity-50"
                                            >
                                              Next
                                            </button>
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })
      )}

      {/* Semester Override Modal */}
      {overrideModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSaveOverride}
            className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3"
          >
            <h3 className="font-title text-title-md text-light-primary">
              Manual Student Semester Override
            </h3>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              {overrideModal.fullName} ({overrideModal.regNo || 'Register No pending'}) · Auto-detected semester:{' '}
              <strong>{overrideModal.batchCurrentSemester ?? 'Not mapped'}</strong>
            </p>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Primary Override Semester</span>
              <input
                type="number"
                min={1}
                max={overrideModal.courseKey === 'BALLB' ? 10 : 6}
                value={overrideSem}
                onChange={(e) => setOverrideSem(Number(e.target.value) || 1)}
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white"
              />
            </label>
            <div className="flex flex-col gap-1">
              <span className="font-label text-label-sm text-light-on-surface-variant">
                Optional Additional Regular Semesters
              </span>
              <div className="flex flex-wrap gap-1.5">
                {Array.from(
                  { length: overrideModal.courseKey === 'BALLB' ? 10 : 6 },
                  (_, i) => i + 1,
                ).map((s) => (
                  <button
                    key={s}
                    type="button"
                    disabled={s === overrideSem}
                    onClick={() =>
                      setOverrideExtraSems((prev) =>
                        prev.includes(s)
                          ? prev.filter((x) => x !== s)
                          : [...prev, s].sort((a, b) => a - b),
                      )
                    }
                    className={`px-2 py-0.5 rounded-xs border font-label text-label-sm cursor-pointer disabled:opacity-40 ${
                      overrideExtraSems.includes(s)
                        ? 'bg-light-tertiary-container text-light-on-tertiary-container border-light-tertiary'
                        : 'bg-white text-light-on-surface border-light-outline-variant'
                    }`}
                  >
                    S{s}
                  </button>
                ))}
              </div>
            </div>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Reason *</span>
              <input
                type="text"
                required
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.target.value)}
                placeholder="e.g. Readmitted student continuing Sem 5"
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setOverrideModal(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingOverride}
                className="px-3.5 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-60"
              >
                {savingOverride ? 'Saving...' : 'Save Override'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Manual Arrear Add Modal */}
      {addArrearModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSaveManualArrear}
            className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3"
          >
            <h3 className="font-title text-title-md text-light-primary">
              Add Manual Arrear Paper
            </h3>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              {addArrearModal.studentName} ({addArrearModal.regNo || 'Register No pending'})
            </p>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Semester</span>
              <select
                value={addArrearSem}
                onChange={(e) => setAddArrearSem(Number(e.target.value) || 1)}
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white"
              >
                {Array.from(
                  { length: addArrearModal.courseKey === 'BALLB' ? 10 : 6 },
                  (_, i) => i + 1,
                ).map((s) => (
                  <option key={s} value={s}>
                    Semester {s}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Paper</span>
              <select
                value={addArrearPaperCode}
                onChange={(e) => setAddArrearPaperCode(e.target.value)}
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white"
              >
                {catalogForModalSem.map((p) => (
                  <option key={p.paperCode} value={p.paperCode}>
                    {p.paperCode} — {p.paperName}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Reason *</span>
              <input
                type="text"
                required
                value={addArrearReason}
                onChange={(e) => setAddArrearReason(e.target.value)}
                placeholder="e.g. Verified withheld result / transfer backlog"
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setAddArrearModal(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingArrear}
                className="px-3.5 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-60"
              >
                {savingArrear ? 'Adding...' : 'Add Arrear Paper'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Remove Arrear Reason Modal */}
      {removeArrearModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={confirmRemoveArrear}
            className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3"
          >
            <h3 className="font-title text-title-md text-light-primary">
              Remove Arrear Paper
            </h3>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              Exclude <strong>{removeArrearModal.paperCode}</strong> (
              {removeArrearModal.paperName}) for {removeArrearModal.candidate.regNo || removeArrearModal.candidate.fullName}?
            </p>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Reason *</span>
              <input
                type="text"
                required
                value={removeArrearReason}
                onChange={(e) => setRemoveArrearReason(e.target.value)}
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setRemoveArrearModal(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingArrear}
                className="px-3.5 py-1.5 rounded-sm bg-red-700 text-white font-label text-label-md cursor-pointer disabled:opacity-60"
              >
                {savingArrear ? 'Removing...' : 'Remove Paper'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Untick Supplementary Paper Mandatory Reason Modal */}
      {untickModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleConfirmUntickPaper}
            className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3"
          >
            <h3 className="font-title text-title-md text-light-primary">
              Exclude Supplementary Paper for Session
            </h3>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              Unticking <strong>{untickModal.paperCode}</strong> ({untickModal.paperName}) for{' '}
              <strong>{untickModal.candidate.regNo || untickModal.candidate.fullName}</strong> will recalculate supplementary fee
              dues immediately.
            </p>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Reason *</span>
              <input
                type="text"
                required
                value={untickReason}
                onChange={(e) => setUntickReason(e.target.value)}
                placeholder="e.g. Student deferring this backlog paper to next session"
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setUntickModal(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-3.5 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer"
              >
                Save Exclusion
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Per-Student Optional Exception Modal */}
      {exceptionModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSaveExceptionModal}
            className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3"
          >
            <h3 className="font-title text-title-md text-light-primary">
              Student Optional Paper Exception
            </h3>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              Override session optional paper for{' '}
              <strong>
                {exceptionModal.candidate.fullName} ({exceptionModal.candidate.regNo || 'Register No pending'})
              </strong>{' '}
              in Semester {exceptionModal.semester}. Other students in this semester remain
              unaffected.
            </p>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Optional Paper</span>
              <select
                value={exceptionPaperCode}
                onChange={(e) => setExceptionPaperCode(e.target.value)}
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white"
              >
                {exceptionModal.options.map((o) => (
                  <option key={o.paperCode} value={o.paperCode}>
                    {o.paperCode} — {o.paperName}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Reason for Exception *</span>
              <input
                type="text"
                required
                value={exceptionReason}
                onChange={(e) => setExceptionReason(e.target.value)}
                placeholder="e.g. Transferred/readmitted student pursuing alternate elective"
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setExceptionModal(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingException}
                className="px-3.5 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-60"
              >
                {savingException ? 'Saving...' : 'Save Exception'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Partial Acknowledgement Reason Modal */}
      {partialAckModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleConfirmPartialAck}
            className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-amber-400 p-5 flex flex-col gap-3"
          >
            <h3 className="font-title text-title-md text-light-primary">
              Issue Partial Acknowledgement
            </h3>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              <strong>
                {partialAckModal.fullName} ({partialAckModal.regNo || 'Register No pending'})
              </strong>{' '}
              still has an unpaid balance of{' '}
              <strong>{formatInr(partialAckModal.balance)}</strong>{' '}
              {partialAckModal.pendingBadge ? `(${partialAckModal.pendingBadge})` : ''}.
            </p>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Mandatory Reason *</span>
              <input
                type="text"
                required
                value={partialAckReason}
                onChange={(e) => setPartialAckReason(e.target.value)}
                placeholder="e.g. Principal approved Regular hall-ticket while Supp challan clears"
                className="px-3 py-2 rounded-sm border border-amber-400 bg-white"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setPartialAckModal(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={issuingAckStuId === partialAckModal.studentId}
                className="px-3.5 py-1.5 rounded-sm bg-amber-700 text-white font-label text-label-md cursor-pointer disabled:opacity-60"
              >
                {issuingAckStuId === partialAckModal.studentId
                  ? 'Issuing...'
                  : 'Issue Partial Acknowledgement'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Reconcile Fee Receipts Preview & Confirm Modal */}
      {reconcilePreview && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleApplyReconcile}
            className="w-full max-w-4xl max-h-[90vh] overflow-y-auto rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-4"
          >
            <div className="flex flex-wrap items-start justify-between border-b border-light-outline-variant pb-3 gap-3">
              <div>
                <h3 className="font-title text-title-md text-light-primary">
                  Reconcile Fee Receipts Preview
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  {reconcilePreview.notificationTitle}
                  {reconcileScope === 'current' && (
                    <>
                      {' '}· Payment Window:{' '}
                      {reconcilePreview.isWindowConfigured
                        ? `${reconcilePreview.applyFrom} → ${reconcilePreview.windowEndDate}`
                        : 'Not configured (Set Apply From — all auto allocations would unlink)'}
                    </>
                  )}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <div className="inline-flex rounded-sm border border-light-outline-variant bg-light-surface-container-low p-0.5 text-xs">
                  <button
                    type="button"
                    disabled={loadingPreview || reconciling}
                    onClick={() => void handleOpenReconcilePreview('current')}
                    className={`px-2.5 py-1 rounded-xs font-label cursor-pointer ${
                      reconcileScope === 'current'
                        ? 'bg-light-primary text-light-on-primary'
                        : 'text-light-on-surface-variant hover:text-light-on-surface'
                    }`}
                  >
                    Current Notification
                  </button>
                  <button
                    type="button"
                    disabled={loadingPreview || reconciling}
                    onClick={() => void handleOpenReconcilePreview('all_open')}
                    className={`px-2.5 py-1 rounded-xs font-label cursor-pointer ${
                      reconcileScope === 'all_open'
                        ? 'bg-light-primary text-light-on-primary'
                        : 'text-light-on-surface-variant hover:text-light-on-surface'
                    }`}
                  >
                    All Open Notifications
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setReconcilePreview(null)}
                  className="text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
                >
                  <span className="material-symbols-outlined">close</span>
                </button>
              </div>
            </div>

            {reconcileScope === 'current' && !reconcilePreview.isWindowConfigured && (
              <div
                role="alert"
                className="px-3 py-2 rounded-xs bg-amber-50 border border-amber-400 font-body text-body-sm text-amber-950"
              >
                <strong>Set Apply From to enable payment matching.</strong> Because Apply From is empty, running reconcile will unlink auto allocations and will not count new receipts automatically.
              </div>
            )}

            {/* Summary KPIs */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div className="p-3 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                <div className="font-label text-label-sm text-light-on-surface-variant">
                  Becoming Historical
                </div>
                <div className="font-title text-title-md text-amber-900 tabular-nums">
                  {reconcilePreview.receiptsBecomingHistorical}
                </div>
              </div>
              <div className="p-3 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                <div className="font-label text-label-sm text-light-on-surface-variant">
                  Auto Receipts Allocated
                </div>
                <div className="font-title text-title-md text-emerald-800 tabular-nums">
                  {reconcilePreview.receiptsAllocatedCount}
                </div>
              </div>
              <div className="p-3 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                <div className="font-label text-label-sm text-light-on-surface-variant">
                  Paid → Not Paid
                </div>
                <div className="font-title text-title-md text-red-800 tabular-nums">
                  {reconcilePreview.studentsPaidToNotPaid}
                </div>
              </div>
              <div className="p-3 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                <div className="font-label text-label-sm text-light-on-surface-variant">
                  Not Paid → Paid
                </div>
                <div className="font-title text-title-md text-emerald-800 tabular-nums">
                  {reconcilePreview.studentsNotPaidToPaid}
                </div>
              </div>
            </div>

            {/* Summary Lines */}
            <div className="p-3 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
              <div className="font-label text-label-sm text-light-primary mb-1">
                Impact Summary
              </div>
              {reconcilePreview.summaryLines.length === 0 ? (
                <div className="font-body text-body-sm text-light-on-surface-variant">
                  0 changes required. All fee counter receipts and student registrations are already up to date.
                </div>
              ) : (
                <ul className="list-disc pl-5 flex flex-col gap-0.5 font-body text-body-sm text-light-on-surface">
                  {reconcilePreview.summaryLines.map((line, idx) => (
                    <li key={idx}>{line}</li>
                  ))}
                </ul>
              )}
            </div>

            {/* Protected Issued Acknowledgements Conflicts */}
            {reconcilePreview.issuedAckConflicts.length > 0 && (
              <div className="p-3 rounded-xs bg-red-50 border border-red-300 flex flex-col gap-2">
                <div className="font-label text-label-md text-red-950">
                  Protected Issued Acknowledgements ({reconcilePreview.issuedAckConflicts.length}) — Left Untouched
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse font-body text-body-sm">
                    <thead>
                      <tr className="border-b border-red-200 text-red-900 font-label text-label-sm">
                        <th className="py-1 pr-3">Roll No</th>
                        <th className="py-1 pr-3">Student</th>
                        <th className="py-1 pr-3">Ack No</th>
                        <th className="py-1">Conflict</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-red-200/70">
                      {reconcilePreview.issuedAckConflicts.map((conflict) => (
                        <tr key={conflict.studentId}>
                          <td className="py-1.5 pr-3 font-mono">{conflict.rollNo}</td>
                          <td className="py-1.5 pr-3">{conflict.fullName}</td>
                          <td className="py-1.5 pr-3 font-mono">{conflict.acknowledgementNo}</td>
                          <td className="py-1.5 text-red-900">{conflict.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Protected Active Issued Acknowledgements */}
            {reconcilePreview.protectedIssuedAckStudents &&
              reconcilePreview.protectedIssuedAckStudents.length > 0 && (
                <div className="p-3 rounded-xs bg-emerald-50 border border-emerald-300 flex flex-col gap-1.5">
                  <div className="font-label text-label-md text-emerald-950">
                    Protected Issued Acknowledgements ({reconcilePreview.protectedIssuedAckStudents.length}) — Skipped During Reconcile
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-xs font-body text-emerald-900">
                    {reconcilePreview.protectedIssuedAckStudents.map((st) => (
                      <span
                        key={st.studentId}
                        className="px-2 py-0.5 rounded-xs bg-white border border-emerald-300 font-mono"
                      >
                        {st.rollNo || st.fullName} ({st.acknowledgementNo})
                      </span>
                    ))}
                  </div>
                </div>
              )}

            {/* Affected Receipts Table */}
            {reconcilePreview.affectedReceipts.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <div className="font-label text-label-md text-light-primary">
                  Affected Receipts ({reconcilePreview.affectedReceipts.length})
                </div>
                <div className="max-h-48 overflow-y-auto border border-light-outline-variant rounded-xs">
                  <table className="w-full text-left border-collapse font-body text-body-sm">
                    <thead className="bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant sticky top-0">
                      <tr>
                        <th className="px-2.5 py-1.5">Receipt</th>
                        <th className="px-2.5 py-1.5">Date</th>
                        <th className="px-2.5 py-1.5">Roll No</th>
                        <th className="px-2.5 py-1.5 text-right">Allocation</th>
                        <th className="px-2.5 py-1.5">Action</th>
                        <th className="px-2.5 py-1.5">Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-light-outline-variant">
                      {reconcilePreview.affectedReceipts.map((r, i) => (
                        <tr key={`${r.examFeeId}-${r.action}-${i}`}>
                          <td className="px-2.5 py-1.5 font-mono">
                            {r.receiptNo || r.receiptId}
                          </td>
                          <td className="px-2.5 py-1.5 font-mono tabular-nums">
                            {r.receiptDate || '—'}
                          </td>
                          <td className="px-2.5 py-1.5 font-mono">{r.rollNo}</td>
                          <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">
                            {formatInr(r.currentAllocatedAmount)} → {formatInr(r.nextAllocatedAmount)}
                          </td>
                          <td className="px-2.5 py-1.5">
                            <span
                              className={`px-1.5 py-0.5 rounded-xs font-label text-[11px] ${
                                r.action === 'unlink'
                                  ? 'bg-red-100 text-red-900'
                                  : r.action === 'trim'
                                    ? 'bg-amber-100 text-amber-900'
                                    : 'bg-emerald-100 text-emerald-900'
                              }`}
                            >
                              {r.action}
                              {r.nextClassification === 'Historical' ? ' → Historical' : ''}
                            </span>
                          </td>
                          <td className="px-2.5 py-1.5 text-light-on-surface-variant">
                            {r.reason}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Affected Students Table */}
            {reconcilePreview.affectedStudents.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <div className="font-label text-label-md text-light-primary">
                  Affected Students ({reconcilePreview.affectedStudents.length})
                </div>
                <div className="max-h-48 overflow-y-auto border border-light-outline-variant rounded-xs">
                  <table className="w-full text-left border-collapse font-body text-body-sm">
                    <thead className="bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant sticky top-0">
                      <tr>
                        <th className="px-2.5 py-1.5">Roll No</th>
                        <th className="px-2.5 py-1.5">Student</th>
                        <th className="px-2.5 py-1.5 text-right">Due</th>
                        <th className="px-2.5 py-1.5 text-right">Fee Paid</th>
                        <th className="px-2.5 py-1.5">Status Transition</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-light-outline-variant">
                      {reconcilePreview.affectedStudents.map((s) => (
                        <tr key={s.studentId}>
                          <td className="px-2.5 py-1.5 font-mono">{s.rollNo}</td>
                          <td className="px-2.5 py-1.5">{s.fullName}</td>
                          <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">
                            {formatInr(s.feeDue)}
                          </td>
                          <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">
                            {formatInr(s.previousFeePaid)} → {formatInr(s.nextFeePaid)}
                          </td>
                          <td className="px-2.5 py-1.5 font-label text-label-sm">
                            {s.previousStatus} → {s.nextStatus}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {reconcilePreview.hasChanges && (
              <label className="flex flex-col gap-1">
                <span className="font-label text-label-sm text-light-on-surface-variant">
                  Note / Reason (optional, saved in Undo history &amp; audit log)
                </span>
                <input
                  type="text"
                  value={reconcileReason}
                  onChange={(e) => setReconcileReason(e.target.value)}
                  placeholder="e.g. Applying Apply From payment window cutoff for Nov/Dec 2026 session"
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                />
              </label>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-light-outline-variant">
              <button
                type="button"
                onClick={() => setReconcilePreview(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Close
              </button>
              <button
                type="submit"
                disabled={
                  reconciling ||
                  !reconcilePreview.hasChanges ||
                  (reconcileScope === 'current' && payload?.notification.status === 'closed')
                }
                title={
                  reconcileScope === 'current' && payload?.notification.status === 'closed'
                    ? 'Closed notifications have frozen allocations'
                    : !reconcilePreview.hasChanges
                      ? 'No changes to apply'
                      : 'Apply reconciliation changes (can be undone)'
                }
                className="px-4 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {reconciling ? 'Applying Reconcile...' : 'Apply Reconcile'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Undo Last Reconcile Confirmation Modal */}
      {undoModalOpen && payload?.latestReconcileBatch && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleConfirmUndoReconcile}
            className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3"
          >
            <h3 className="font-title text-title-md text-light-primary">
              Undo Last Reconcile
            </h3>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              Restore all allocations and registration fee totals modified in batch{' '}
              <span className="font-mono">{payload.latestReconcileBatch.id}</span> (applied{' '}
              {new Date(payload.latestReconcileBatch.createdAt).toLocaleString('en-IN')})?
            </p>
            {payload.latestReconcileBatch.summaryLines.length > 0 && (
              <div className="px-2.5 py-1.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-body text-body-sm">
                {payload.latestReconcileBatch.summaryLines.join(' · ')}
              </div>
            )}
            {payload.latestReconcileBatch.reason && (
              <div className="px-2.5 py-1.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-body text-body-sm">
                Batch note: {payload.latestReconcileBatch.reason}
              </div>
            )}
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Reason (optional)</span>
              <input
                type="text"
                value={undoReason}
                onChange={(e) => setUndoReason(e.target.value)}
                placeholder="e.g. Need to adjust Apply From date first"
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setUndoModalOpen(false)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={undoingBatch}
                className="px-3.5 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-60"
              >
                {undoingBatch ? 'Restoring...' : 'Confirm Undo'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Combined Printable & Voidable Acknowledgement Modal */}
      <ExamAcknowledgementModal
        acknowledgement={activeAckModal}
        notification={payload?.notification || null}
        studentMeta={activeAckMeta}
        canVoid={canEdit}
        onClose={() => goBack('exams/candidates')}
        onVoid={handleVoidOrReissueAck}
        onReissueWithRegNo={handleConfirmReissueWithRegNo}
      />

      {reissueRegNoModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Reissue Acknowledgement With Register Number"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!reissueRegNoReason.trim()) {
                showToast('Enter a mandatory reason to reissue the acknowledgement.');
                return;
              }
              void handleConfirmReissueWithRegNo(
                reissueRegNoModal.ack.id,
                reissueRegNoReason.trim(),
              );
            }}
            className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3"
          >
            <h3 className="font-title text-title-md text-light-primary">
              Reissue Acknowledgement With Register Number
            </h3>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              <strong>{reissueRegNoModal.candidate.fullName}</strong> now has mapped Register Number{' '}
              <span className="font-mono font-semibold text-light-primary">
                {reissueRegNoModal.ack.currentStudentRegNo || reissueRegNoModal.candidate.regNo}
              </span>
              . Confirming will void pending acknowledgement{' '}
              <span className="font-mono">{reissueRegNoModal.ack.acknowledgementNo}</span> and issue a new replacement acknowledgement with the mapped Register Number.
            </p>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Reason *</span>
              <input
                type="text"
                required
                value={reissueRegNoReason}
                onChange={(e) => setReissueRegNoReason(e.target.value)}
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setReissueRegNoModal(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={reissuingWithRegNo || !reissueRegNoReason.trim()}
                className="px-3.5 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-60"
              >
                {reissuingWithRegNo ? 'Reissuing...' : 'Void & Reissue With Reg No'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Payment Cleanup Report Modal */}
      {cleanupReportOpen && cleanupReport && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Payment Cleanup Report"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeCleanupReport();
          }}
        >
          <div className="w-full max-w-4xl max-h-[90vh] overflow-y-auto rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-4">
            <div className="flex items-start justify-between border-b border-light-outline-variant pb-3 gap-3">
              <div>
                <h3 className="font-title text-title-md text-light-primary">
                  Payment Cleanup Report
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Run {cleanupReport.runId} · Completed{' '}
                  {new Date(cleanupReport.ranAt).toLocaleString('en-IN')}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={exportingCleanupCsv}
                  onClick={() => void handleExportCleanupCsv()}
                  className="px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer disabled:opacity-60"
                >
                  {exportingCleanupCsv ? 'Exporting...' : 'Export CSV'}
                </button>
                <button
                  type="button"
                  onClick={closeCleanupReport}
                  aria-label="Close cleanup report"
                  className="text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
                >
                  <span className="material-symbols-outlined">close</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div className="p-3 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                <div className="font-label text-label-sm text-light-on-surface-variant">
                  Receipts Set Historical
                </div>
                <div className="font-title text-title-md text-light-primary tabular-nums">
                  {cleanupReport.receiptsHistoricalCount}
                </div>
              </div>
              <div className="p-3 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                <div className="font-label text-label-sm text-light-on-surface-variant">
                  Students Changed Status
                </div>
                <div className="font-title text-title-md text-amber-900 tabular-nums">
                  {cleanupReport.studentsChangedCount}
                </div>
              </div>
              <div className="p-3 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                <div className="font-label text-label-sm text-light-on-surface-variant">
                  Issued Ack Conflicts
                </div>
                <div className="font-title text-title-md text-red-800 tabular-nums">
                  {cleanupReport.issuedAckConflicts.length}
                </div>
              </div>
            </div>

            {cleanupReport.issuedAckConflicts.length > 0 && (
              <div className="p-3 rounded-xs bg-red-50 border border-red-300 flex flex-col gap-2">
                <div className="font-label text-label-md text-red-950">
                  Issued acknowledgement affected by payment cleanup ({cleanupReport.issuedAckConflicts.length})
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse font-body text-body-sm">
                    <thead>
                      <tr className="border-b border-red-200 text-red-900 font-label text-label-sm">
                        <th className="py-1 pr-3">Roll No</th>
                        <th className="py-1 pr-3">Full Name</th>
                        <th className="py-1 pr-3">Notification</th>
                        <th className="py-1 pr-3">Ack No</th>
                        <th className="py-1">Conflict</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-red-200/70">
                      {cleanupReport.issuedAckConflicts.map((c) => (
                        <tr key={`${c.notificationId}-${c.studentId}-${c.allocationId}`}>
                          <td className="py-1.5 pr-3 font-mono">{c.rollNo}</td>
                          <td className="py-1.5 pr-3">{c.fullName}</td>
                          <td className="py-1.5 pr-3">{c.notificationTitle}</td>
                          <td className="py-1.5 pr-3 font-mono">{c.acknowledgementNo}</td>
                          <td className="py-1.5 text-red-900">{c.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <div className="font-label text-label-md text-light-primary">
                Affected Students ({cleanupReport.affectedStudents.length})
              </div>
              {cleanupReport.affectedStudents.length === 0 ? (
                <div className="p-4 rounded-xs border border-light-outline-variant font-body text-body-sm text-light-on-surface-variant">
                  No student totals changed during startup cleanup.
                </div>
              ) : (
                <div className="max-h-72 overflow-y-auto border border-light-outline-variant rounded-xs">
                  <table className="w-full text-left border-collapse font-body text-body-sm">
                    <thead className="bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant sticky top-0">
                      <tr>
                        <th className="px-2.5 py-1.5">Roll No</th>
                        <th className="px-2.5 py-1.5">Full Name</th>
                        <th className="px-2.5 py-1.5">Notification</th>
                        <th className="px-2.5 py-1.5">Before Status</th>
                        <th className="px-2.5 py-1.5">After Status</th>
                        <th className="px-2.5 py-1.5 text-right">Before → After Paid</th>
                        <th className="px-2.5 py-1.5">Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-light-outline-variant">
                      {cleanupReport.affectedStudents.map((s) => (
                        <tr key={`${s.notificationId}-${s.studentId}`}>
                          <td className="px-2.5 py-1.5 font-mono">{s.rollNo}</td>
                          <td className="px-2.5 py-1.5">{s.fullName}</td>
                          <td className="px-2.5 py-1.5">{s.notificationTitle}</td>
                          <td className="px-2.5 py-1.5 font-label text-label-sm">
                            {s.beforeStatus}
                          </td>
                          <td className="px-2.5 py-1.5 font-label text-label-sm">
                            {s.afterStatus}
                          </td>
                          <td className="px-2.5 py-1.5 text-right font-mono tabular-nums whitespace-nowrap">
                            {formatInr(s.beforeFeePaid)} → {formatInr(s.afterFeePaid)}
                          </td>
                          <td className="px-2.5 py-1.5 text-light-on-surface-variant">
                            {s.reason}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Right-Side Candidate Details & Why This Status Drawer */}
      <ExamCandidateDrawer
        open={Boolean(activeCandId && (activeDrawerCandidate || activeDrawerItem))}
        notification={payload?.notification || null}
        candidate={activeDrawerCandidate}
        activeItem={activeDrawerItem}
        activeTab={activeCandTab}
        onChangeTab={(tab) =>
          updateCandidateQuery(
            {
              candId: activeCandId,
              candTab: tab === 'why' ? 'why' : undefined,
            },
            { openGroups: Array.from(openKeys) },
          )
        }
        onClose={() => goBack('exams/candidates')}
        onStepCandidate={handleStepDrawerCandidate}
        canPrev={activeCandIndex > 0}
        canNext={activeCandIndex >= 0 && activeCandIndex < orderedCandidateEntries.length - 1}
        positionLabel={
          activeCandIndex >= 0
            ? `${activeCandIndex + 1} / ${orderedCandidateEntries.length}`
            : ''
        }
        canAddOrEdit={canAddOrEdit}
        canEdit={canEdit}
        issuingAck={Boolean(activeCandId && issuingAckStuId === activeCandId)}
        suppressKeyboard={Boolean(
          !isActive ||
            activeAckModal ||
            overrideModal ||
            addArrearModal ||
            removeArrearModal ||
            untickModal ||
            exceptionModal ||
            partialAckModal ||
            reconcilePreview ||
            undoModalOpen ||
            cleanupReportOpen,
        )}
        onIssueAck={(cand) => void handleIssueAckDirect(cand)}
        onIssuePartialAck={(cand) => {
          setPartialAckReason('');
          setPartialAckModal(cand);
        }}
        onReissueAck={(cand, voidedAckId) => void handleReissueAck(cand, voidedAckId)}
        onOpenAckModal={(ackId) =>
          updateCandidateQuery(
            { ackId },
            {
              push: true,
              highlightId: activeCandId,
              openGroups: Array.from(openKeys),
            },
          )
        }
        onOpenProfile={(stuId) =>
          navigate('student-details', {
            studentId: stuId,
            rowId: stuId,
            openGroups: Array.from(openKeys),
            peerStudentIds: filteredList.map((item) => item.studentId),
          })
        }
        fetchWhy={fetchCandidatePaymentWhy}
        onRecalculateAllocations={handleRecalculateCandidateAllocations}
        recalculatingAllocations={Boolean(activeCandId && recalculatingStuId === activeCandId)}
        onConfirmAllocation={handleConfirmAllocation}
        onChangeAllocationSemester={handleChangeAllocationSemester}
        onApplySurplusSuggestion={handleApplySurplusSuggestion}
        allocationBusyId={allocationBusyId}
        liveRefreshKey={liveEventSeq}
      />
    </div>
  );
};
