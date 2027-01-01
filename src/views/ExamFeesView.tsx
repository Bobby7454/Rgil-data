import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { TableSkeletonRows } from '../components/RecordsLoadingState';
import { useRecords } from '../context/RecordsContext';
import { useRouteRestoration } from '../hooks/useRouteRestoration';
import { parseEnumParam, parsePositiveIntParam } from '../utils/navigationState';
import { normProgramme } from '../data/aknuCatalog';
import {
  normalizeAcademicYear,
  normalizeBatchLabel,
} from '../utils/examFeeNormalization';
import type {
  ExamFeeAllocationSummary,
  ExamFeeDeletePreview,
  ExamFeeHead,
  ExamFeeRecord,
  ExamFeeType,
  FeeAllocationTargetOption,
  FeeCounterCorrectionItem,
  FeeMatchReviewRecord,
} from '../types/academic';
import {
  exportExamFeesCsv,
  exportExamFeesExcel,
  exportFeeCounterCorrectionsExcel,
} from '../utils/spreadsheet';
import { stripBbaFromText } from '../utils/acknowledgementFormat';
import { defaultBatchForCourse, generateBatchOptionsForCourse } from '../data/aknuCatalog';
import {
  captureWindowScrollAnchor,
  formatLiveSyncTime,
  restoreWindowScrollAnchor,
} from '../utils/liveSync';

const PAGE_SIZE = 15;
const VALID_FEE_TYPES = ['All', 'Regular', 'Supplementary'] as const;
const VALID_FEE_HEADS = ['All', 'Exam Fee', 'UG Exam Fee', 'UG Supply Fee'] as const;
const VALID_MATCH_FILTERS = ['All', 'Matched', 'Unmatched'] as const;
const VALID_CLASSIFICATIONS = [
  'All',
  'Live',
  'Backfilled',
  'Historical',
  'Allocated',
  'Unallocated',
  'Overpaid',
  'Ignored',
] as const;
const VALID_SORT_FIELDS = [
  'rollNo',
  'studentName',
  'course',
  'batch',
  'academicYear',
  'semester',
  'feeHead',
  'feeType',
  'amount',
  'classification',
  'receiptNo',
  'receiptDate',
  'paymentMode',
  'paymentRef',
  'counter',
] as const;
const VALID_SORT_DIRS = ['asc', 'desc'] as const;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type LedgerClassificationFilter = (typeof VALID_CLASSIFICATIONS)[number];

type ExamFeeSortField =
  | 'rollNo'
  | 'studentName'
  | 'course'
  | 'batch'
  | 'academicYear'
  | 'semester'
  | 'feeHead'
  | 'feeType'
  | 'amount'
  | 'classification'
  | 'receiptNo'
  | 'receiptDate'
  | 'paymentMode'
  | 'paymentRef'
  | 'counter';

function formatInr(amount: number): string {
  const num = Number(amount || 0);
  return `₹${num.toLocaleString('en-IN', {
    minimumFractionDigits: num % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatSyncTimestamp(iso: string | null): string {
  if (!iso) return 'Not synced yet';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function cleanRoll(raw?: string | null): string {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

const FEE_HEAD_OPTIONS: ExamFeeHead[] = ['Exam Fee', 'UG Exam Fee', 'UG Supply Fee'];
const FEE_TYPE_OPTIONS: ExamFeeType[] = ['Regular', 'Supplementary'];

export const ExamFeesView: React.FC<{ embedded?: boolean }> = () => {
  const {
    activeStudents,
    examFees,
    examFeesLastSynced,
    examFeesError,
    liveSyncStatus,
    liveLastSyncedAt,
    liveEventSeq,
    examNotifications,
    batchSemesterProgress,
    refreshExamFees,
    fetchExamFeesLedger,
    previewDeleteExamFees,
    softDeleteExamFee,
    bulkSoftDeleteExamFees,
    restoreExamFee,
    fetchFeeAllocationTargets,
    attachExamFeeAllocation,
    moveExamFeeAllocation,
    unlinkExamFeeAllocation,
    fetchFeeMatchReviews,
    confirmFeeMatchReview,
    rejectFeeMatchReview,
    createStudentFromFeeReview,
    unlinkFeeMatch,
    fetchFeeCounterCorrections,
    isLoadingRecords,
    currentRoute,
    historyState,
    navigationNonce,
    navigate,
    updateRouteQuery,
    consumeRowHighlight,
    resetRouteFilters,
    hasPermission,
    showToast,
  } = useRecords();
  const canExport = hasPermission('canExport');
  const canEdit = hasPermission('canEdit');
  const canManageFees = hasPermission('canDelete') || hasPermission('canEdit');

  const isLedgerRoute = currentRoute.routeKey === 'exams/fee-ledger';
  const qObj = useMemo(
    () => (isLedgerRoute ? currentRoute.query : {}),
    [isLedgerRoute, currentRoute.query],
  );

  const search = qObj.q || '';
  const [searchInput, setSearchInput] = useState(search);

  useEffect(() => {
    setSearchInput((prev) => (prev.trim() === search ? prev : search));
  }, [search, navigationNonce]);

  const course = qObj.course || 'All courses';
  const batch = qObj.batch || 'All batches';
  const academicYear = qObj.ay || 'All years';
  const semFilter =
    qObj.sem === 'ALL' || (qObj.sem && /^\d+$/.test(qObj.sem)) ? qObj.sem : 'CURRENT';
  const feeType: 'All' | ExamFeeType = parseEnumParam(qObj.type, VALID_FEE_TYPES, 'All');
  const feeHead: 'All' | ExamFeeHead = parseEnumParam(qObj.head, VALID_FEE_HEADS, 'All');
  const matchFilter: 'All' | 'Matched' | 'Unmatched' = parseEnumParam(
    qObj.matched,
    VALID_MATCH_FILTERS,
    'All',
  );
  const classificationFilter: LedgerClassificationFilter = parseEnumParam(
    qObj.cls,
    VALID_CLASSIFICATIONS,
    'All',
  );
  const dateFrom = qObj.from && ISO_DATE_RE.test(qObj.from) ? qObj.from : '';
  const dateTo = qObj.to && ISO_DATE_RE.test(qObj.to) ? qObj.to : '';
  const sortField: ExamFeeSortField = parseEnumParam(
    qObj.sort,
    VALID_SORT_FIELDS,
    'receiptDate',
  );
  const sortDir: 'asc' | 'desc' = parseEnumParam(qObj.dir, VALID_SORT_DIRS, 'desc');
  const page = parsePositiveIntParam(qObj.page, 1);
  const showDeleted = qObj.deleted === '1';

  const [refreshing, setRefreshing] = useState(false);
  const [deletedCount, setDeletedCount] = useState(0);
  const [deletedInclusiveFees, setDeletedInclusiveFees] = useState<ExamFeeRecord[] | null>(null);
  const [includeDeletedExport, setIncludeDeletedExport] = useState(false);
  const [exportingWithDeleted, setExportingWithDeleted] = useState(false);

  // Selection for bulk soft delete
  const [selectedFeeIds, setSelectedFeeIds] = useState<Set<string>>(new Set());

  // Soft-delete preview & confirmation modal
  const [deleteModal, setDeleteModal] = useState<{
    ids: string[];
    loading: boolean;
    error: string | null;
    preview: ExamFeeDeletePreview | null;
  } | null>(null);
  const [deleteReason, setDeleteReason] = useState('');
  const [deleteTypedConfirm, setDeleteTypedConfirm] = useState('');
  const [deletingFees, setDeletingFees] = useState(false);

  // Restore modal
  const [restoreModal, setRestoreModal] = useState<ExamFeeRecord | null>(null);
  const [restoreReason, setRestoreReason] = useState('');
  const [restoringFee, setRestoringFee] = useState(false);

  // Manual allocation action modal (Attach / Move / Unlink)
  const [allocModal, setAllocModal] = useState<{
    mode: 'attach' | 'move' | 'unlink';
    fee: ExamFeeRecord;
    allocation?: ExamFeeAllocationSummary;
  } | null>(null);
  const [allocTargets, setAllocTargets] = useState<FeeAllocationTargetOption[]>([]);
  const [loadingTargets, setLoadingTargets] = useState(false);
  const [selectedTargetRegId, setSelectedTargetRegId] = useState('');
  const [allocAmount, setAllocAmount] = useState('');
  const [allocReason, setAllocReason] = useState('');
  const [confirmClosedAdj, setConfirmClosedAdj] = useState(false);
  const [showClosedTargets, setShowClosedTargets] = useState(false);
  const [savingAlloc, setSavingAlloc] = useState(false);

  // Aadhaar / Student Match Review Queue + Fee Counter Corrections state
  const [activeSubTab, setActiveSubTab] = useState<'ledger' | 'reviews' | 'corrections'>('ledger');
  const [reviewsList, setReviewsList] = useState<FeeMatchReviewRecord[]>([]);
  const [reviewCounts, setReviewCounts] = useState<Record<string, number>>({});
  const [loadingReviews, setLoadingReviews] = useState(false);
  const [correctionsList, setCorrectionsList] = useState<FeeCounterCorrectionItem[]>([]);
  const [loadingCorrections, setLoadingCorrections] = useState(false);
  const [reviewStatusFilter, setReviewStatusFilter] = useState<string>('attention');
  const [saveVariantByReview, setSaveVariantByReview] = useState<Record<string, boolean>>({});
  const [manualSearchByReview, setManualSearchByReview] = useState<Record<string, string>>({});
  const [manualStudentByReview, setManualStudentByReview] = useState<Record<string, string>>({});
  const [reviewActionBusyId, setReviewActionBusyId] = useState<string | null>(null);

  const [rejectModalReview, setRejectModalReview] = useState<FeeMatchReviewRecord | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const [createStudentReview, setCreateStudentReview] = useState<FeeMatchReviewRecord | null>(null);
  const [newStuForm, setNewStuForm] = useState({
    admissionNo: '',
    fullName: '',
    fatherName: '',
    dob: '',
    gender: '',
    course: 'LL.B. (3-Year)',
    batch: defaultBatchForCourse('LL.B. (3-Year)'),
    mobile: '',
    aadhaarConsentNote: '',
  });

  const [unlinkMatchFee, setUnlinkMatchFee] = useState<ExamFeeRecord | null>(null);
  const [unlinkMatchReason, setUnlinkMatchReason] = useState('');
  const [unlinkingMatch, setUnlinkingMatch] = useState(false);

  const loadReviews = useCallback(
    async (silent = false) => {
      if (!silent) setLoadingReviews(true);
      try {
        const res = await fetchFeeMatchReviews();
        setReviewsList(res.items || []);
        setReviewCounts(res.counts || {});
      } catch {
        // handled quietly
      } finally {
        if (!silent) setLoadingReviews(false);
      }
    },
    [fetchFeeMatchReviews],
  );

  const loadCorrections = useCallback(async () => {
    setLoadingCorrections(true);
    try {
      const items = await fetchFeeCounterCorrections();
      setCorrectionsList(items);
    } catch {
      // handled quietly
    } finally {
      setLoadingCorrections(false);
    }
  }, [fetchFeeCounterCorrections]);

  const updateLedgerQuery = useCallback(
    (patch: Record<string, string | number | boolean | null | undefined>) => {
      if (!isLedgerRoute) return;
      updateRouteQuery({ ...qObj, ...patch });
    },
    [isLedgerRoute, qObj, updateRouteQuery],
  );

  const reloadLedgerState = useCallback(
    async (withDeleted = showDeleted, silent = false) => {
      const res = await fetchExamFeesLedger(withDeleted);
      setDeletedCount(res.deletedCount);
      if (withDeleted) {
        setDeletedInclusiveFees(res.items);
      } else {
        setDeletedInclusiveFees(null);
      }
      void loadReviews(silent);
      return res;
    },
    [fetchExamFeesLedger, loadReviews, showDeleted],
  );

  useEffect(() => {
    let cancelled = false;
    void fetchExamFeesLedger(showDeleted)
      .then((res) => {
        if (cancelled) return;
        setDeletedCount(res.deletedCount);
        setDeletedInclusiveFees(showDeleted ? res.items : null);
      })
      .catch(() => {
        // handled quietly if unauthenticated/loading
      });
    void loadReviews();
    return () => {
      cancelled = true;
    };
  }, [fetchExamFeesLedger, loadReviews, showDeleted]);

  // Live SSE / visible-tab fallback silent refresh without resetting filters, sort, pagination, checkboxes, or scroll
  useEffect(() => {
    if (liveEventSeq <= 0) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const timer = window.setTimeout(() => {
      const scrollY = captureWindowScrollAnchor();
      void reloadLedgerState(showDeleted, true)
        .catch(() => {
          // ignore transient silent poll failures
        })
        .finally(() => {
          restoreWindowScrollAnchor(scrollY);
        });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [liveEventSeq, reloadLedgerState, showDeleted]);

  const activeLedgerItems = useMemo(() => {
    if (showDeleted && deletedInclusiveFees) {
      return deletedInclusiveFees;
    }
    return examFees;
  }, [deletedInclusiveFees, examFees, showDeleted]);

  useEffect(() => {
    const activeIds = new Set(activeLedgerItems.filter((f) => !f.deletedAt).map((f) => f.id));
    setSelectedFeeIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (activeIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [activeLedgerItems]);

  useRouteRestoration({
    routeKey: 'exams/fee-ledger',
    ready: !(isLoadingRecords && activeLedgerItems.length === 0),
    historyState,
    navigationNonce,
    onConsumeHighlight: consumeRowHighlight,
  });

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await reloadLedgerState(showDeleted);
      showToast('Exam fee records refreshed.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to refresh exam fee records.');
    } finally {
      setRefreshing(false);
    }
  };

  const toggleSort = (field: ExamFeeSortField) => {
    if (sortField === field) {
      const nextDir = sortDir === 'asc' ? 'desc' : 'asc';
      updateLedgerQuery({ dir: nextDir === 'desc' && field === 'receiptDate' ? undefined : nextDir, page: undefined });
      return;
    }
    const nextDir = field === 'amount' || field === 'receiptDate' ? 'desc' : 'asc';
    updateLedgerQuery({
      sort: field === 'receiptDate' ? undefined : field,
      dir: nextDir,
      page: undefined,
    });
  };

  const courseOptions = useMemo(() => {
    const set = new Set<string>(['LL.B. (3-Year)', 'B.A. LL.B. (5-Year)']);
    for (const item of activeLedgerItems) {
      const canonical = normProgramme(item.course, item.rollNo);
      if (canonical) set.add(canonical);
    }
    return Array.from(set).sort();
  }, [activeLedgerItems]);

  const batchOptions = useMemo(() => {
    const set = new Set<string>();
    for (const item of activeLedgerItems) {
      const itemCourse = normProgramme(item.course, item.rollNo);
      if (course !== 'All courses' && itemCourse !== course) continue;
      const b = normalizeBatchLabel(item.batch, itemCourse, item.rollNo);
      if (b) set.add(b);
    }
    return Array.from(set).sort().reverse();
  }, [activeLedgerItems, course]);

  const academicYearOptions = useMemo(() => {
    const set = new Set<string>();
    for (const item of activeLedgerItems) {
      const ay = normalizeAcademicYear(item.academicYear, item.receiptDate);
      if (ay) set.add(ay);
    }
    return Array.from(set).sort().reverse();
  }, [activeLedgerItems]);

  const { currentSemesters, openNotificationIds } = useMemo(() => {
    const sems = new Set<number>();
    const openIds = new Set<string>();
    for (const n of examNotifications) {
      if (n.status !== 'open') continue;
      openIds.add(n.id);
      for (const s of n.semestersByProgramme?.LLB || []) if (s > 0) sems.add(s);
      for (const s of n.semestersByProgramme?.BALLB || []) if (s > 0) sems.add(s);
      for (const s of n.extraSupplementaryByProgramme?.LLB || []) if (s > 0) sems.add(s);
      for (const s of n.extraSupplementaryByProgramme?.BALLB || []) if (s > 0) sems.add(s);
    }
    if (sems.size === 0) {
      for (const bp of batchSemesterProgress) {
        if (bp.currentSemester > 0) sems.add(bp.currentSemester);
      }
    }
    return { currentSemesters: sems, openNotificationIds: openIds };
  }, [batchSemesterProgress, examNotifications]);

  const semesterOptions = useMemo(() => {
    let maxSem = 6;
    for (const s of currentSemesters) {
      if (s > maxSem) maxSem = s;
    }
    for (const item of activeLedgerItems) {
      if (item.semester && item.semester > maxSem) maxSem = item.semester;
      for (const s of item.semesters || []) {
        if (s > maxSem) maxSem = s;
      }
    }
    maxSem = Math.min(10, maxSem);
    const out: number[] = [];
    for (let i = 1; i <= maxSem; i++) out.push(i);
    return out;
  }, [activeLedgerItems, currentSemesters]);

  const matchesNonSemesterFilters = useCallback(
    (item: ExamFeeRecord) => {
      const itemCourse = normProgramme(item.course, item.rollNo);
      const itemBatch = normalizeBatchLabel(item.batch, itemCourse, item.rollNo);
      const itemAy = normalizeAcademicYear(item.academicYear, item.receiptDate);

      const q = search.trim().toLowerCase();
      if (q) {
        const hay = `${item.rollNo} ${item.studentName} ${item.fatherName} ${item.receiptNo} ${item.paymentRef} ${item.counter}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (course !== 'All courses' && itemCourse !== course) return false;
      if (batch !== 'All batches' && itemBatch !== batch) return false;
      if (academicYear !== 'All years' && itemAy !== academicYear) return false;
      if (feeType !== 'All' && item.feeType !== feeType) return false;
      if (feeHead !== 'All' && item.feeHead !== feeHead) return false;
      if (matchFilter === 'Matched' && !item.matched) return false;
      if (matchFilter === 'Unmatched' && item.matched) return false;
      if (classificationFilter !== 'All') {
        const cls = item.classification || 'Unallocated';
        const timing = item.timingClassification || 'Historical';
        if (classificationFilter === 'Live') {
          if (timing !== 'Live') return false;
        } else if (classificationFilter === 'Backfilled') {
          if (timing !== 'Backfilled') return false;
        } else if (classificationFilter === 'Overpaid') {
          if (!item.isOverpaid) return false;
        } else if (classificationFilter === 'Historical') {
          if (cls !== 'Historical' && timing !== 'Historical') return false;
        } else if (cls !== classificationFilter) {
          return false;
        }
      }
      if (dateFrom && (!item.receiptDate || item.receiptDate < dateFrom)) return false;
      if (dateTo && (!item.receiptDate || item.receiptDate > dateTo)) return false;
      return true;
    },
    [
      academicYear,
      batch,
      classificationFilter,
      course,
      dateFrom,
      dateTo,
      feeHead,
      feeType,
      matchFilter,
      search,
    ],
  );

  const matchesSemesterFilter = useCallback(
    (item: ExamFeeRecord) => {
      if (semFilter === 'ALL') return true;
      const itemSems =
        item.semesters && item.semesters.length > 0
          ? item.semesters
          : item.semester
            ? [item.semester]
            : [];
      if (/^\d+$/.test(semFilter)) {
        return itemSems.includes(Number(semFilter));
      }
      // semFilter === 'CURRENT'
      const allocatedToOpen = (item.allocations || []).some((a) =>
        openNotificationIds.has(a.notificationId),
      );
      if (allocatedToOpen) return true;
      if (item.timingClassification === 'Historical') return false;
      if (currentSemesters.size === 0) return true;
      if (itemSems.length === 0) return true;
      return itemSems.some((s) => currentSemesters.has(s));
    },
    [currentSemesters, openNotificationIds, semFilter],
  );

  const matchesLedgerFilters = useCallback(
    (item: ExamFeeRecord) => matchesNonSemesterFilters(item) && matchesSemesterFilter(item),
    [matchesNonSemesterFilters, matchesSemesterFilter],
  );

  const nonSemesterFilteredCount = useMemo(
    () => activeLedgerItems.filter(matchesNonSemesterFilters).length,
    [activeLedgerItems, matchesNonSemesterFilters],
  );

  const filtered = useMemo(
    () => activeLedgerItems.filter(matchesLedgerFilters),
    [activeLedgerItems, matchesLedgerFilters],
  );

  const hiddenByCurrentCount =
    semFilter === 'CURRENT' ? Math.max(0, nonSemesterFilteredCount - filtered.length) : 0;

  const sortLedgerList = useCallback(
    (source: ExamFeeRecord[]) => {
      const list = [...source];
      const dir = sortDir === 'asc' ? 1 : -1;
      list.sort((a, b) => {
        switch (sortField) {
          case 'amount':
            return (Number(a.amount || 0) - Number(b.amount || 0)) * dir;
          case 'semester': {
            const sa = a.semester ?? a.semesters?.[0] ?? 0;
            const sb = b.semester ?? b.semesters?.[0] ?? 0;
            return (sa - sb) * dir;
          }
          case 'receiptDate':
            return (
              String(a.receiptDate || '').localeCompare(String(b.receiptDate || '')) * dir ||
              String(a.receiptNo || '').localeCompare(String(b.receiptNo || ''), undefined, { numeric: true }) * dir
            );
          case 'rollNo':
          case 'receiptNo':
          case 'batch':
          case 'academicYear':
            return (
              String(a[sortField] || '').localeCompare(String(b[sortField] || ''), undefined, {
                numeric: true,
                sensitivity: 'base',
              }) * dir
            );
          default:
            return (
              String(a[sortField] || '').localeCompare(String(b[sortField] || ''), undefined, {
                sensitivity: 'base',
              }) * dir
            );
        }
      });
      return list;
    },
    [sortDir, sortField],
  );

  const sortedFiltered = useMemo(() => sortLedgerList(filtered), [filtered, sortLedgerList]);

  // Summary cards ALWAYS exclude soft-deleted receipts
  const summary = useMemo(() => {
    let totalAmount = 0;
    let totalCount = 0;
    let regularAmount = 0;
    let regularCount = 0;
    let supplementaryAmount = 0;
    let supplementaryCount = 0;
    let unmatchedCount = 0;
    const paidRolls = new Set<string>();

    for (const item of filtered) {
      if (item.deletedAt) continue;
      totalCount += 1;
      const amt = Number(item.amount || 0);
      totalAmount += amt;
      if (item.feeType === 'Regular') {
        regularAmount += amt;
        regularCount += 1;
      } else {
        supplementaryAmount += amt;
        supplementaryCount += 1;
      }
      if (!item.matched) unmatchedCount += 1;
      const key = item.matchedStudentId || cleanRoll(item.rollNo);
      if (key) paidRolls.add(key);
    }

    return {
      totalAmount,
      totalCount,
      regularAmount,
      regularCount,
      supplementaryAmount,
      supplementaryCount,
      studentsPaidCount: paidRolls.size,
      unmatchedCount,
    };
  }, [filtered]);

  const totalPages = Math.max(1, Math.ceil(sortedFiltered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageSlice = sortedFiltered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const hasActiveFilters = Boolean(
    search.trim() ||
      course !== 'All courses' ||
      batch !== 'All batches' ||
      academicYear !== 'All years' ||
      semFilter !== 'CURRENT' ||
      feeType !== 'All' ||
      feeHead !== 'All' ||
      matchFilter !== 'All' ||
      classificationFilter !== 'All' ||
      dateFrom ||
      dateTo ||
      showDeleted,
  );

  const resetFilters = () => {
    setSearchInput('');
    resetRouteFilters('exams/fee-ledger');
  };

  const handleExport = async (format: 'csv' | 'xlsx') => {
    setExportingWithDeleted(true);
    try {
      let rowsToExport = sortedFiltered;
      if (includeDeletedExport && !showDeleted) {
        const res = await fetchExamFeesLedger(true);
        rowsToExport = sortLedgerList(res.items.filter(matchesLedgerFilters));
      } else if (!includeDeletedExport) {
        rowsToExport = sortedFiltered.filter((f) => !f.deletedAt);
      }
      if (format === 'csv') {
        exportExamFeesCsv(rowsToExport, { includeDeleted: includeDeletedExport });
      } else {
        exportExamFeesExcel(rowsToExport, { includeDeleted: includeDeletedExport });
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to export exam fee ledger.');
    } finally {
      setExportingWithDeleted(false);
    }
  };

  const openDeletePreviewModal = async (ids: string[]) => {
    const cleanIds = Array.from(new Set(ids.filter(Boolean)));
    if (cleanIds.length === 0) return;
    setDeleteReason('');
    setDeleteTypedConfirm('');
    setDeleteModal({ ids: cleanIds, loading: true, error: null, preview: null });
    try {
      const preview = await previewDeleteExamFees(cleanIds);
      setDeleteModal({ ids: cleanIds, loading: false, error: null, preview });
    } catch (err) {
      setDeleteModal({
        ids: cleanIds,
        loading: false,
        error: err instanceof Error ? err.message : 'Failed to load deletion impact preview.',
        preview: null,
      });
    }
  };

  const handleConfirmSoftDelete = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deleteModal?.preview) return;
    const reasonClean = deleteReason.trim();
    if (!reasonClean) {
      showToast('Enter a mandatory reason before deleting receipt(s).');
      return;
    }
    const preview = deleteModal.preview;
    if (preview.requiresTypedReceiptNo) {
      const expected = preview.expectedConfirmValue.trim().toLowerCase();
      if (deleteTypedConfirm.trim().toLowerCase() !== expected) {
        showToast(`Type "${preview.expectedConfirmValue}" exactly to confirm voiding linked acknowledgements.`);
        return;
      }
    }
    setDeletingFees(true);
    try {
      if (deleteModal.ids.length === 1) {
        await softDeleteExamFee({
          id: deleteModal.ids[0],
          reason: reasonClean,
          confirmReceiptNo: deleteTypedConfirm.trim() || undefined,
          confirmText: deleteTypedConfirm.trim() || undefined,
        });
      } else {
        await bulkSoftDeleteExamFees({
          ids: deleteModal.ids,
          reason: reasonClean,
          confirmReceiptNo: deleteTypedConfirm.trim() || undefined,
          confirmText: deleteTypedConfirm.trim() || undefined,
        });
      }
      setSelectedFeeIds((prev) => {
        const next = new Set(prev);
        for (const id of deleteModal.ids) next.delete(id);
        return next;
      });
      setDeleteModal(null);
      await reloadLedgerState(showDeleted).catch(() => {});
    } catch {
      // toast handled in context
    } finally {
      setDeletingFees(false);
    }
  };

  const handleConfirmRestore = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!restoreModal) return;
    const clean = restoreReason.trim();
    if (!clean) {
      showToast('Enter a mandatory reason before restoring this receipt.');
      return;
    }
    setRestoringFee(true);
    try {
      await restoreExamFee({ id: restoreModal.id, reason: clean });
      setRestoreModal(null);
      setRestoreReason('');
      await reloadLedgerState(showDeleted).catch(() => {});
    } catch {
      // toast handled in context
    } finally {
      setRestoringFee(false);
    }
  };

  const openAttachOrMoveModal = async (
    mode: 'attach' | 'move',
    fee: ExamFeeRecord,
    allocation?: ExamFeeAllocationSummary,
  ) => {
    setAllocModal({ mode, fee, allocation });
    setAllocTargets([]);
    setSelectedTargetRegId('');
    setAllocReason('');
    setConfirmClosedAdj(false);
    setShowClosedTargets(false);
    const unalloc = Number(
      (fee.unallocatedAmount !== undefined ? fee.unallocatedAmount : fee.amount).toFixed(2),
    );
    setAllocAmount(mode === 'attach' ? String(unalloc) : String(allocation?.allocatedAmount ?? ''));
    setLoadingTargets(true);
    try {
      const targets = await fetchFeeAllocationTargets({
        studentId: fee.matchedStudentId || undefined,
        rollNo: fee.rollNo || undefined,
      });
      const filteredTargets =
        mode === 'move' && allocation
          ? targets.filter((t) => t.registrationId !== allocation.registrationId)
          : targets;
      setAllocTargets(filteredTargets);
      const nonClosedTargets = filteredTargets.filter((t) => t.notificationStatus !== 'closed');
      const preferred =
        nonClosedTargets.find(
          (t) => t.kind === fee.feeType && t.balance > 0 && t.notificationStatus === 'open',
        ) ||
        nonClosedTargets.find((t) => t.kind === fee.feeType && t.notificationStatus === 'open') ||
        nonClosedTargets.find((t) => t.balance > 0 && t.notificationStatus === 'open') ||
        nonClosedTargets[0] ||
        null;
      if (preferred) {
        setSelectedTargetRegId(preferred.registrationId);
        if (mode === 'attach') {
          const suggested =
            preferred.balance > 0 ? Math.min(unalloc, preferred.balance) : unalloc;
          setAllocAmount(String(Number(suggested.toFixed(2))));
        }
      }
    } catch {
      // toast handled in context
    } finally {
      setLoadingTargets(false);
    }
  };

  const openUnlinkModal = (fee: ExamFeeRecord, allocation: ExamFeeAllocationSummary) => {
    setAllocModal({ mode: 'unlink', fee, allocation });
    setAllocTargets([]);
    setSelectedTargetRegId('');
    setAllocAmount(String(allocation.allocatedAmount));
    setAllocReason('');
    setConfirmClosedAdj(false);
    setShowClosedTargets(false);
  };

  const closedTargetsCount = useMemo(
    () => allocTargets.filter((t) => t.notificationStatus === 'closed').length,
    [allocTargets],
  );

  const visibleAllocTargets = useMemo(
    () =>
      showClosedTargets
        ? allocTargets
        : allocTargets.filter((t) => t.notificationStatus !== 'closed'),
    [allocTargets, showClosedTargets],
  );

  const selectedTargetOption = useMemo(
    () => allocTargets.find((t) => t.registrationId === selectedTargetRegId) || null,
    [allocTargets, selectedTargetRegId],
  );

  const allocNeedsClosedConfirm = useMemo(() => {
    if (!allocModal) return false;
    if (allocModal.allocation) {
      const srcNotif = examNotifications.find(
        (n) => n.id === allocModal.allocation!.notificationId,
      );
      if (srcNotif?.status === 'closed') return true;
    }
    if (selectedTargetOption?.notificationStatus === 'closed') return true;
    return false;
  }, [allocModal, examNotifications, selectedTargetOption]);

  const handleSubmitAllocModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!allocModal) return;
    const reasonClean = allocReason.trim();
    if (!reasonClean) {
      showToast('Enter a mandatory reason for this allocation adjustment.');
      return;
    }
    if (allocNeedsClosedConfirm && !confirmClosedAdj) {
      showToast('Confirm the closed-notification adjustment checkbox to proceed.');
      return;
    }
    setSavingAlloc(true);
    try {
      if (allocModal.mode === 'attach') {
        if (!selectedTargetRegId) {
          showToast('Select a target registration.');
          return;
        }
        const parsedAmt = Number(allocAmount);
        await attachExamFeeAllocation({
          examFeeId: allocModal.fee.id,
          registrationId: selectedTargetRegId,
          amount: Number.isFinite(parsedAmt) && parsedAmt > 0 ? parsedAmt : undefined,
          reason: reasonClean,
          confirmClosedAdjustment: confirmClosedAdj,
        });
      } else if (allocModal.mode === 'move' && allocModal.allocation) {
        if (!selectedTargetRegId) {
          showToast('Select a target registration.');
          return;
        }
        await moveExamFeeAllocation(allocModal.allocation.id, {
          targetRegistrationId: selectedTargetRegId,
          reason: reasonClean,
          confirmClosedAdjustment: confirmClosedAdj,
        });
      } else if (allocModal.mode === 'unlink' && allocModal.allocation) {
        await unlinkExamFeeAllocation(allocModal.allocation.id, {
          reason: reasonClean,
          confirmClosedAdjustment: confirmClosedAdj,
        });
      }
      setAllocModal(null);
    } catch {
      // toast handled in context
    } finally {
      setSavingAlloc(false);
    }
  };

  const reviewAttentionCount =
    Number(reviewCounts.conflict || 0) +
    Number(reviewCounts.pending_review || 0) +
    Number(reviewCounts.unmatched || 0);

  const filteredReviews = useMemo(() => {
    return reviewsList.filter((r) => {
      if (reviewStatusFilter === 'attention') {
        return r.status === 'conflict' || r.status === 'pending_review' || r.status === 'unmatched';
      }
      if (reviewStatusFilter === 'all') return true;
      return r.status === reviewStatusFilter;
    });
  }, [reviewStatusFilter, reviewsList]);

  const handleConfirmReviewCandidate = async (
    review: FeeMatchReviewRecord,
    studentId: string,
    defaultSaveVariant: boolean,
  ) => {
    if (!studentId) return;
    setReviewActionBusyId(review.id);
    try {
      const saveVariant =
        saveVariantByReview[review.id] !== undefined
          ? saveVariantByReview[review.id]
          : defaultSaveVariant;
      await confirmFeeMatchReview(review.id, {
        studentId,
        saveAadhaarVariant: review.enteredKind === 'aadhaar' ? saveVariant : false,
      });
      await reloadLedgerState(showDeleted);
    } catch {
      // toast handled in context
    } finally {
      setReviewActionBusyId(null);
    }
  };

  const handleConfirmRejectReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rejectModalReview) return;
    const clean = rejectReason.trim();
    if (!clean) {
      showToast('Enter a mandatory reason before rejecting this match.');
      return;
    }
    setReviewActionBusyId(rejectModalReview.id);
    try {
      await rejectFeeMatchReview(rejectModalReview.id, clean);
      setRejectModalReview(null);
      setRejectReason('');
      await loadReviews();
    } catch {
      // toast handled in context
    } finally {
      setReviewActionBusyId(null);
    }
  };

  const openCreateStudentModal = (review: FeeMatchReviewRecord) => {
    const inferredCourse = review.course?.includes('5') ? 'B.A. LL.B. (5-Year)' : 'LL.B. (3-Year)';
    setNewStuForm({
      admissionNo: '',
      fullName: review.studentName || '',
      fatherName: review.fatherName || '',
      dob: '',
      gender: '',
      course: inferredCourse,
      batch: review.batch || defaultBatchForCourse(inferredCourse),
      mobile: '',
      aadhaarConsentNote: 'Created from Aadhaar fee receipt review',
    });
    setCreateStudentReview(review);
  };

  const handleCreateStudentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createStudentReview) return;
    if (!newStuForm.admissionNo.trim() || !newStuForm.fullName.trim()) {
      showToast('Admission Number and Full Name are required.');
      return;
    }
    setReviewActionBusyId(createStudentReview.id);
    try {
      await createStudentFromFeeReview(createStudentReview.id, {
        admissionNo: newStuForm.admissionNo.trim(),
        fullName: newStuForm.fullName.trim(),
        fatherName: newStuForm.fatherName.trim(),
        dob: newStuForm.dob.trim(),
        gender: newStuForm.gender,
        course: newStuForm.course,
        batch: newStuForm.batch,
        mobile: newStuForm.mobile.trim(),
        aadhaarConsentNote: newStuForm.aadhaarConsentNote.trim(),
      });
      setCreateStudentReview(null);
      await reloadLedgerState(showDeleted);
    } catch {
      // toast handled in context
    } finally {
      setReviewActionBusyId(null);
    }
  };

  const handleConfirmUnlinkMatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!unlinkMatchFee) return;
    setUnlinkingMatch(true);
    try {
      await unlinkFeeMatch(
        unlinkMatchFee.id,
        unlinkMatchReason.trim() || 'Unlinked from Exam Fees ledger',
      );
      setUnlinkMatchFee(null);
      setUnlinkMatchReason('');
      await reloadLedgerState(showDeleted);
    } catch {
      // toast handled in context
    } finally {
      setUnlinkingMatch(false);
    }
  };

  const handleRowOpen = (item: ExamFeeRecord) => {
    if (item.matched && item.matchedStudentId) {
      navigate('student-details', {
        studentId: item.matchedStudentId,
        rowId: item.id,
        peerStudentIds: sortedFiltered
          .filter((r) => r.matched && r.matchedStudentId)
          .map((r) => r.matchedStudentId as string),
      });
    }
  };

  const columns: { field: ExamFeeSortField; label: string; align?: 'left' | 'right' }[] = [
    { field: 'rollNo', label: 'Roll No' },
    { field: 'studentName', label: 'Student Name' },
    { field: 'course', label: 'Course' },
    { field: 'batch', label: 'Batch' },
    { field: 'academicYear', label: 'Academic Year' },
    { field: 'semester', label: 'Semester' },
    { field: 'feeHead', label: 'Fee Head' },
    { field: 'feeType', label: 'Type' },
    { field: 'amount', label: 'Amount', align: 'right' },
    { field: 'classification', label: 'Classification' },
    { field: 'receiptNo', label: 'Receipt No' },
    { field: 'receiptDate', label: 'Date' },
    { field: 'paymentMode', label: 'Payment Mode' },
    { field: 'paymentRef', label: 'Reference' },
    { field: 'counter', label: 'Counter' },
  ];

  return (
    <div className="flex flex-col gap-gutter-md">
      {/* Header */}
      {currentRoute.rawHash.startsWith('#/exam-fees') ? (
        <header className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-gutter-md pb-gutter-sm border-b border-light-outline-variant">
          <div>
            <h1 className="font-headline text-headline-lg text-light-on-surface text-balance">
              Exam Fees
            </h1>
            <div className="flex flex-wrap items-center gap-x-gutter-md gap-y-1 mt-0.5">
              <p className="font-body text-body-md text-light-on-surface-variant text-pretty">
                Regular and Supplementary exam fee receipts synced from the college fee counter.
              </p>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-label text-label-md text-light-primary tabular-nums">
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
                <span title={formatSyncTimestamp(examFeesLastSynced)}>
                  Last synced {formatLiveSyncTime(liveLastSyncedAt || examFeesLastSynced)}
                </span>
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-gutter-xs shrink-0">
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
              className="inline-flex items-center gap-gutter-xs px-3 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low disabled:opacity-60 cursor-pointer"
            >
              <span className={`material-symbols-outlined text-[18px] ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true">
                refresh
              </span>
              <span className="font-label text-label-md whitespace-nowrap">
                {refreshing ? 'Refreshing...' : 'Refresh'}
              </span>
            </button>

            {canExport && (
              <>
                <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-low font-label text-label-sm text-light-on-surface cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeDeletedExport}
                    onChange={(e) => setIncludeDeletedExport(e.target.checked)}
                  />
                  <span>Include deleted</span>
                </label>
                <button
                  type="button"
                  disabled={exportingWithDeleted || (sortedFiltered.length === 0 && !includeDeletedExport)}
                  onClick={() => void handleExport('csv')}
                  className="inline-flex items-center gap-gutter-xs px-3 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                    csv
                  </span>
                  <span className="font-label text-label-md whitespace-nowrap">Export CSV</span>
                </button>
                <button
                  type="button"
                  disabled={exportingWithDeleted || (sortedFiltered.length === 0 && !includeDeletedExport)}
                  onClick={() => void handleExport('xlsx')}
                  className="inline-flex items-center gap-gutter-xs px-3 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                    download
                  </span>
                  <span className="font-label text-label-md whitespace-nowrap">Export Excel</span>
                </button>
              </>
            )}
          </div>
        </header>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-gutter-sm px-4 py-3 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant">
          <div className="flex flex-wrap items-center gap-gutter-sm">
            <span className="font-title text-title-sm text-light-primary">
              Fee Counter Receipts Ledger
            </span>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-label text-label-md text-light-primary tabular-nums">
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
              <span title={formatSyncTimestamp(examFeesLastSynced)}>
                Last synced {formatLiveSyncTime(liveLastSyncedAt || examFeesLastSynced)}
              </span>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-gutter-xs shrink-0">
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
              className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low disabled:opacity-60 cursor-pointer"
            >
              <span className={`material-symbols-outlined text-[17px] ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true">
                refresh
              </span>
              <span className="font-label text-label-md whitespace-nowrap">
                {refreshing ? 'Refreshing...' : 'Refresh'}
              </span>
            </button>
            {canExport && (
              <>
                <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-low font-label text-label-sm text-light-on-surface cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeDeletedExport}
                    onChange={(e) => setIncludeDeletedExport(e.target.checked)}
                  />
                  <span>Include deleted</span>
                </label>
                <button
                  type="button"
                  disabled={exportingWithDeleted || (sortedFiltered.length === 0 && !includeDeletedExport)}
                  onClick={() => void handleExport('csv')}
                  className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
                    csv
                  </span>
                  <span className="font-label text-label-md whitespace-nowrap">Export CSV</span>
                </button>
                <button
                  type="button"
                  disabled={exportingWithDeleted || (sortedFiltered.length === 0 && !includeDeletedExport)}
                  onClick={() => void handleExport('xlsx')}
                  className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
                    download
                  </span>
                  <span className="font-label text-label-md whitespace-nowrap">Export Excel</span>
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Sub-Tab Switcher: Receipts Ledger | Review Matches */}
      <div
        role="tablist"
        aria-label="Exam fee sections"
        className="flex flex-wrap items-center gap-gutter-xs border-b border-light-outline-variant"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'ledger'}
          onClick={() => setActiveSubTab('ledger')}
          className={`inline-flex items-center gap-1.5 px-4 py-2 border-b-2 font-label text-label-md cursor-pointer transition-colors ${
            activeSubTab === 'ledger'
              ? 'border-light-primary text-light-primary bg-light-surface-container-lowest'
              : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
          }`}
        >
          <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
            receipt_long
          </span>
          <span>Receipts Ledger</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'reviews'}
          onClick={() => {
            setActiveSubTab('reviews');
            void loadReviews();
          }}
          className={`inline-flex items-center gap-1.5 px-4 py-2 border-b-2 font-label text-label-md cursor-pointer transition-colors ${
            activeSubTab === 'reviews'
              ? 'border-light-primary text-light-primary bg-light-surface-container-lowest'
              : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
          }`}
        >
          <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
            rule_folder
          </span>
          <span>Review Matches</span>
          {reviewAttentionCount > 0 && (
            <span className="inline-flex items-center px-1.5 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-mono text-[11px] tabular-nums">
              {reviewAttentionCount}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'corrections'}
          onClick={() => {
            setActiveSubTab('corrections');
            void loadCorrections();
          }}
          className={`inline-flex items-center gap-1.5 px-4 py-2 border-b-2 font-label text-label-md cursor-pointer transition-colors ${
            activeSubTab === 'corrections'
              ? 'border-light-primary text-light-primary bg-light-surface-container-lowest'
              : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
          }`}
        >
          <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
            fact_check
          </span>
          <span>Fee Counter Corrections</span>
          {correctionsList.length > 0 && (
            <span className="inline-flex items-center px-1.5 py-0.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-mono text-[11px] tabular-nums">
              {correctionsList.length}
            </span>
          )}
        </button>
      </div>

      {activeSubTab === 'reviews' ? (
        <section aria-label="Aadhaar and Roll No Match Reviews" className="flex flex-col gap-gutter-md">
          <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { key: 'attention', label: `Needs Attention (${reviewAttentionCount})` },
                  { key: 'conflict', label: `Conflicts (${reviewCounts.conflict || 0})` },
                  { key: 'pending_review', label: `Pending Review (${reviewCounts.pending_review || 0})` },
                  { key: 'unmatched', label: `Unmatched (${reviewCounts.unmatched || 0})` },
                  { key: 'confirmed', label: `Confirmed (${reviewCounts.confirmed || 0})` },
                  { key: 'rejected', label: `Rejected (${reviewCounts.rejected || 0})` },
                  { key: 'all', label: 'All' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setReviewStatusFilter(tab.key)}
                  className={`px-3 py-1.5 rounded-sm font-label text-label-sm cursor-pointer ${
                    reviewStatusFilter === tab.key
                      ? 'bg-light-primary text-light-on-primary'
                      : 'bg-light-surface-container-low border border-light-outline-variant text-light-on-surface hover:bg-light-surface-container'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              disabled={loadingReviews}
              onClick={() => void loadReviews()}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white text-light-primary font-label text-label-sm cursor-pointer disabled:opacity-60"
            >
              <span className={`material-symbols-outlined text-[16px] ${loadingReviews ? 'animate-spin' : ''}`}>
                refresh
              </span>
              <span>{loadingReviews ? 'Refreshing...' : 'Refresh Queue'}</span>
            </button>
          </div>

          {loadingReviews && reviewsList.length === 0 ? (
            <div className="p-8 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-center font-body text-body-md text-light-on-surface-variant">
              Loading fee receipt match reviews...
            </div>
          ) : filteredReviews.length === 0 ? (
            <div className="p-8 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-center font-body text-body-md text-emerald-800">
              No fee match reviews in this filter.
            </div>
          ) : (
            <div className="flex flex-col gap-gutter-md">
              {filteredReviews.map((rev) => {
                const topCandidate = rev.candidates[0] || null;
                const defaultSaveVariant = Boolean(
                  topCandidate && topCandidate.aadhaarDistance === 1,
                );
                const saveVariantChecked =
                  saveVariantByReview[rev.id] !== undefined
                    ? saveVariantByReview[rev.id]
                    : defaultSaveVariant;
                const manualQ = (manualSearchByReview[rev.id] || '').trim().toLowerCase();
                const manualMatches =
                  manualQ.length >= 2
                    ? activeStudents
                        .filter((st) =>
                          `${st.fullName} ${st.fatherName} ${st.admissionNo} ${st.regNo}`
                            .toLowerCase()
                            .includes(manualQ),
                        )
                        .slice(0, 8)
                    : [];
                const selectedManualId = manualStudentByReview[rev.id] || '';
                const isBusy = reviewActionBusyId === rev.id;

                return (
                  <article
                    key={rev.id}
                    className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3 pb-2.5 border-b border-light-outline-variant">
                      <div className="flex flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-title-sm text-light-primary font-semibold">
                            {rev.enteredMasked || '—'}
                          </span>
                          <span className="px-2 py-0.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-label text-[11px] text-light-on-surface">
                            {rev.enteredKind === 'aadhaar' ? 'Aadhaar' : rev.enteredKind === 'register_no' ? 'Register No' : 'Identifier'}
                          </span>
                          {rev.entryKind === 'walkin' && (
                            <span className="px-2 py-0.5 rounded-xs bg-light-tertiary-container/50 border border-light-tertiary/40 font-label text-[11px] text-light-primary">
                              Walk-in
                            </span>
                          )}
                          {rev.enteredKind === 'aadhaar' && rev.verhoeffValid !== null && (
                            <span
                              className={`px-2 py-0.5 rounded-xs font-label text-[11px] ${
                                rev.verhoeffValid
                                  ? 'bg-success-container text-on-success-container'
                                  : 'bg-light-error-container text-light-on-error-container'
                              }`}
                            >
                              {rev.verhoeffValid ? 'Verhoeff Valid' : 'Checksum Typo'}
                            </span>
                          )}
                          <span
                            className={`px-2 py-0.5 rounded-xs font-label text-[11px] ${
                              rev.status === 'conflict'
                                ? 'bg-light-error-container text-light-on-error-container'
                                : rev.status === 'confirmed' || rev.status === 'auto_linked'
                                  ? 'bg-success-container text-on-success-container'
                                  : 'bg-warning-container text-on-warning-container'
                            }`}
                          >
                            {rev.status.replace('_', ' ')}
                          </span>
                        </div>
                        <div className="font-body text-body-md text-light-on-surface">
                          <strong>{rev.studentName || 'Unknown'}</strong>
                          {rev.fatherName ? ` · S/o / D/o ${rev.fatherName}` : ''}
                          {rev.course ? ` · ${rev.course}` : ''}
                          {rev.batch ? ` · ${rev.batch}` : ''}
                        </div>
                        <div className="font-mono text-label-sm text-light-on-surface-variant tabular-nums">
                          Receipt {rev.receiptNo || rev.receiptId} · {rev.receiptDate || 'No date'} · {rev.feeHead} ({rev.feeType}) · {formatInr(rev.amount)}
                        </div>
                        {rev.conflictReason && (
                          <div className="mt-1 px-2.5 py-1.5 rounded-xs bg-red-50 border border-red-300 font-body text-body-sm text-red-900">
                            {rev.conflictReason}
                          </div>
                        )}
                        {rev.matchedStudentId && (rev.status === 'confirmed' || rev.status === 'auto_linked') && (
                          <div className="mt-1 font-body text-body-sm text-emerald-800">
                            Linked to <strong>{rev.matchedStudentName}</strong> ({rev.matchedStudentRegNo || rev.matchedStudentAdmissionNo || 'Pending RegNo'}) · Method: {rev.matchMethod}
                          </div>
                        )}
                      </div>

                      {canEdit && (rev.status === 'conflict' || rev.status === 'pending_review' || rev.status === 'unmatched') && (
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => openCreateStudentModal(rev)}
                            className="px-3 py-1.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant text-light-primary hover:bg-light-surface-container font-label text-label-sm cursor-pointer disabled:opacity-50"
                          >
                            + Create New Student
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              setRejectReason('');
                              setRejectModalReview(rev);
                            }}
                            className="px-3 py-1.5 rounded-sm border border-red-300 bg-red-50 text-red-900 hover:bg-red-100 font-label text-label-sm cursor-pointer disabled:opacity-50"
                          >
                            Reject Match
                          </button>
                        </div>
                      )}
                    </div>

                    {rev.enteredKind === 'aadhaar' &&
                      canEdit &&
                      (rev.status === 'conflict' || rev.status === 'pending_review' || rev.status === 'unmatched') && (
                        <label className="inline-flex items-center gap-2 font-body text-body-sm text-light-on-surface cursor-pointer">
                          <input
                            type="checkbox"
                            checked={saveVariantChecked}
                            onChange={(e) =>
                              setSaveVariantByReview((prev) => ({
                                ...prev,
                                [rev.id]: e.target.checked,
                              }))
                            }
                          />
                          <span>
                            Save fee counter Aadhaar as an alias (<code className="font-mono">aadhaar_variant</code>) on the confirmed student so future receipts with the same entry auto-link
                          </span>
                        </label>
                      )}

                    {rev.candidates.length > 0 && (
                      <div className="flex flex-col gap-2">
                        <div className="font-label text-label-sm text-light-on-surface-variant uppercase">
                          Suggested Student Candidates ({rev.candidates.length})
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                          {rev.candidates.map((cand) => (
                            <div
                              key={cand.studentId}
                              className="p-3 rounded-sm border border-light-outline-variant bg-light-surface-container-low flex flex-col justify-between gap-2"
                            >
                              <div className="flex flex-col gap-1">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-title text-title-sm text-light-on-surface">
                                    {cand.fullName}
                                  </span>
                                  <span className="font-mono text-label-sm text-light-primary">
                                    {cand.regNo || cand.admissionNo || 'Pending RegNo'}
                                  </span>
                                </div>
                                <div className="font-body text-body-sm text-light-on-surface-variant">
                                  {cand.fatherName ? `Father: ${cand.fatherName} · ` : ''}
                                  {cand.course} · {cand.batch}
                                  {cand.aadhaarMasked ? ` · Aadhaar ${cand.aadhaarMasked}` : ''}
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5 mt-1">
                                  {cand.aadhaarDistance !== null && (
                                    <span className="px-1.5 py-0.5 rounded-xs bg-white border border-light-outline-variant font-mono text-[11px]">
                                      Aadhaar Dist: {cand.aadhaarDistance}
                                    </span>
                                  )}
                                  <span className="px-1.5 py-0.5 rounded-xs bg-white border border-light-outline-variant font-mono text-[11px]">
                                    Name: {Math.round(cand.nameScore * 100)}%
                                  </span>
                                  <span className="px-1.5 py-0.5 rounded-xs bg-white border border-light-outline-variant font-mono text-[11px]">
                                    Father: {Math.round(cand.fatherScore * 100)}%
                                  </span>
                                  <span
                                    className={`px-1.5 py-0.5 rounded-xs font-label text-[11px] ${
                                      cand.courseBatchMatch === true
                                        ? 'bg-success-container text-on-success-container'
                                        : cand.courseBatchMatch === null
                                          ? 'bg-slate-100 border border-slate-300 text-slate-700'
                                          : 'bg-warning-container text-on-warning-container'
                                    }`}
                                  >
                                    {cand.courseBatchMatch === true
                                      ? 'Course & Batch Match'
                                      : cand.courseBatchMatch === null
                                        ? 'Cohort not provided'
                                        : 'Course/Batch Differs'}
                                  </span>
                                </div>
                                <div className="font-body text-[11px] text-light-on-surface-variant">
                                  {cand.reason}
                                </div>
                              </div>

                              {canEdit &&
                                (rev.status === 'conflict' || rev.status === 'pending_review' || rev.status === 'unmatched') && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() =>
                                      void handleConfirmReviewCandidate(
                                        rev,
                                        cand.studentId,
                                        cand.aadhaarDistance === 1,
                                      )
                                    }
                                    className="w-full px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-sm cursor-pointer disabled:opacity-50"
                                  >
                                    {isBusy ? 'Confirming...' : 'Confirm Match'}
                                  </button>
                                )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {canEdit &&
                      (rev.status === 'conflict' || rev.status === 'pending_review' || rev.status === 'unmatched') && (
                        <div className="pt-2 border-t border-light-outline-variant flex flex-col sm:flex-row sm:items-end gap-2">
                          <label className="flex-1 flex flex-col gap-1">
                            <span className="font-label text-label-sm text-light-on-surface-variant">
                              Manual Student Lookup (if not listed above)
                            </span>
                            <input
                              type="search"
                              value={manualSearchByReview[rev.id] || ''}
                              onChange={(e) =>
                                setManualSearchByReview((prev) => ({
                                  ...prev,
                                  [rev.id]: e.target.value,
                                }))
                              }
                              placeholder="Type name, admission no., or register no. (min 2 chars)"
                              className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                            />
                          </label>
                          {manualMatches.length > 0 && (
                            <select
                              value={selectedManualId || manualMatches[0].id}
                              onChange={(e) =>
                                setManualStudentByReview((prev) => ({
                                  ...prev,
                                  [rev.id]: e.target.value,
                                }))
                              }
                              className="flex-1 px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                            >
                              {manualMatches.map((st) => (
                                <option key={st.id} value={st.id}>
                                  {st.fullName} ({st.regNo || st.admissionNo || 'Pending'}) · {st.course} · {st.batch}
                                </option>
                              ))}
                            </select>
                          )}
                          {manualMatches.length > 0 && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() =>
                                void handleConfirmReviewCandidate(
                                  rev,
                                  selectedManualId || manualMatches[0].id,
                                  false,
                                )
                              }
                              className="px-3 py-1.5 rounded-sm bg-emerald-700 text-white hover:bg-emerald-800 font-label text-label-sm cursor-pointer disabled:opacity-50 shrink-0"
                            >
                              Link Selected Student
                            </button>
                          )}
                        </div>
                      )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      ) : activeSubTab === 'corrections' ? (
        <section aria-label="Fee Counter Corrections Report" className="flex flex-col gap-gutter-md">
          <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-title text-title-md text-light-on-surface">
                Fee Counter Aadhaar &amp; Name Corrections Report
              </h2>
              <p className="font-body text-body-sm text-light-on-surface-variant">
                Receipts linked where the fee counter Aadhaar had a typo (digit distance &gt; 0) or the entered payer/student name differed from official college records. Send this list to the counter operator to fix master records.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={loadingCorrections}
                onClick={() => void loadCorrections()}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white text-light-primary font-label text-label-sm cursor-pointer disabled:opacity-60"
              >
                <span className={`material-symbols-outlined text-[16px] ${loadingCorrections ? 'animate-spin' : ''}`}>
                  refresh
                </span>
                <span>{loadingCorrections ? 'Loading...' : 'Refresh'}</span>
              </button>
              <button
                type="button"
                disabled={correctionsList.length === 0}
                onClick={() => {
                  exportFeeCounterCorrectionsExcel(correctionsList);
                  showToast('Exported Fee Counter Corrections Excel report.');
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer disabled:opacity-50"
              >
                <span className="material-symbols-outlined text-[16px]">download</span>
                <span>Export Excel</span>
              </button>
            </div>
          </div>

          {loadingCorrections && correctionsList.length === 0 ? (
            <div className="p-8 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-center font-body text-body-md text-light-on-surface-variant">
              Loading fee counter corrections report...
            </div>
          ) : correctionsList.length === 0 ? (
            <div className="p-8 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-center font-body text-body-md text-emerald-800">
              No fee counter Aadhaar or name discrepancies detected on linked receipts.
            </div>
          ) : (
            <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Receipt</th>
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Student (DB)</th>
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Counter Entered Name</th>
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Aadhaar Diff (Masked)</th>
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Type &amp; Method</th>
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                  {correctionsList.map((c) => (
                    <tr key={c.reviewId}>
                      <td className="px-3 py-2 font-mono text-mono-sm whitespace-nowrap">
                        <div className="font-semibold">{c.receiptNo}</div>
                        <div className="text-[11px] text-light-on-surface-variant">
                          {c.receiptDate} · {c.counter || 'Counter'}
                        </div>
                      </td>
                      <td className="px-3 py-2">
                        <div className="font-semibold">{c.recordName || '—'}</div>
                        <div className="font-mono text-[11px] text-light-primary">
                          {c.studentRegNo || c.studentAdmissionNo || 'Pending RegNo'}
                        </div>
                      </td>
                      <td className="px-3 py-2">
                        <div>{c.enteredName || '—'}</div>
                        {c.nameScore !== null && (
                          <div className="font-mono text-[11px] text-light-on-surface-variant">
                            Name match: {Math.round(c.nameScore * 100)}%
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px] whitespace-nowrap">
                        <div>Counter: {c.enteredAadhaarMasked || '—'}</div>
                        <div>Record: {c.recordAadhaarMasked || '—'}</div>
                        {c.aadhaarDistance !== null && c.aadhaarDistance > 0 && (
                          <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label">
                            {c.aadhaarDistance} digit typo
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="px-1.5 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label text-[11px]">
                            {c.correctionType.replace(/_/g, ' ')}
                          </span>
                          {c.entryKind === 'walkin' && (
                            <span className="px-1.5 py-0.5 rounded-xs bg-slate-100 border border-slate-300 font-label text-[11px]">
                              Walk-in
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[11px] text-light-on-surface-variant mt-0.5">
                          {c.matchMethod}
                        </div>
                      </td>
                      <td className="px-3 py-2 font-mono text-right tabular-nums whitespace-nowrap">
                        {formatInr(c.amount)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : (
        <>

      {/* Server Error Alert */}
      {examFeesError && (
        <div
          role="alert"
          className="px-4 py-3 rounded-sm bg-light-error-container border border-light-error/30 text-light-on-error-container flex flex-wrap items-center justify-between gap-gutter-sm"
        >
          <div className="flex items-center gap-gutter-sm">
            <span className="material-symbols-outlined text-[20px] shrink-0" aria-hidden="true">
              error
            </span>
            <span className="font-body text-body-md">
              Failed to load exam fee records: {examFeesError}
            </span>
          </div>
          <button
            type="button"
            onClick={() => void handleRefresh()}
            className="px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* 4 Summary Cards */}
      <section aria-label="Exam fee totals" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-gutter-sm">
        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-1">
          <span className="font-label text-label-md text-light-on-surface-variant uppercase">
            Total Collected
          </span>
          <span className="font-headline text-headline-md text-light-primary tabular-nums">
            {formatInr(summary.totalAmount)}
          </span>
          <span className="font-body text-label-md text-light-on-surface-variant tabular-nums">
            {summary.totalCount} receipt{summary.totalCount === 1 ? '' : 's'}
            {hasActiveFilters ? ' (filtered)' : ''}
          </span>
        </div>

        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-1">
          <span className="font-label text-label-md text-light-on-surface-variant uppercase">
            Regular Total
          </span>
          <span className="font-headline text-headline-md text-success tabular-nums">
            {formatInr(summary.regularAmount)}
          </span>
          <span className="font-body text-label-md text-light-on-surface-variant tabular-nums">
            {summary.regularCount} regular receipt{summary.regularCount === 1 ? '' : 's'}
          </span>
        </div>

        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-1">
          <span className="font-label text-label-md text-light-on-surface-variant uppercase">
            Supplementary Total
          </span>
          <span className="font-headline text-headline-md text-light-tertiary tabular-nums">
            {formatInr(summary.supplementaryAmount)}
          </span>
          <span className="font-body text-label-md text-light-on-surface-variant tabular-nums">
            {summary.supplementaryCount} supply receipt{summary.supplementaryCount === 1 ? '' : 's'}
          </span>
        </div>

        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-1">
          <span className="font-label text-label-md text-light-on-surface-variant uppercase">
            Students Who Paid
          </span>
          <span className="font-headline text-headline-md text-light-on-surface tabular-nums">
            {summary.studentsPaidCount}
          </span>
          <span className="font-body text-label-md text-light-on-surface-variant tabular-nums">
            {summary.unmatchedCount > 0
              ? `${summary.unmatchedCount} unmatched receipt${summary.unmatchedCount === 1 ? '' : 's'}`
              : 'All receipts matched to student rolls'}
          </span>
        </div>
      </section>

      {/* Filter Toolbar */}
      <section
        aria-label="Exam fee filters"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-gutter-sm items-end">
          <label className="sm:col-span-2 lg:col-span-1 flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Search</span>
            <div className="relative flex items-center">
              <span
                className="material-symbols-outlined text-light-on-surface-variant text-[18px] absolute left-3 pointer-events-none"
                aria-hidden="true"
              >
                search
              </span>
              <input
                type="search"
                value={searchInput}
                onChange={(e) => {
                  const raw = e.target.value;
                  setSearchInput(raw);
                  updateLedgerQuery({ q: raw.trim() || undefined, page: undefined });
                }}
                placeholder="Name, roll no., receipt no."
                className="w-full pl-9 pr-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md focus:border-light-primary focus:ring-1 focus:ring-light-primary"
              />
            </div>
          </label>

          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Semester</span>
            <select
              value={semFilter}
              onChange={(e) => {
                const v = e.target.value;
                updateLedgerQuery({
                  sem: v === 'CURRENT' ? undefined : v,
                  page: undefined,
                });
              }}
              aria-label="Filter by semester"
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
            >
              <option value="CURRENT">
                {currentSemesters.size > 0
                  ? `Current Semester(s) (${Array.from(currentSemesters)
                      .sort((a, b) => a - b)
                      .map((s) => `Sem ${s}`)
                      .join(', ')})`
                  : 'Current Semester'}
              </option>
              {semesterOptions.map((s) => (
                <option key={s} value={String(s)}>
                  Semester {s}
                </option>
              ))}
              <option value="ALL">All Semesters</option>
            </select>
          </label>

          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Course</span>
            <select
              value={course}
              onChange={(e) => {
                const v = e.target.value;
                updateLedgerQuery({
                  course: v === 'All courses' ? undefined : v,
                  batch: undefined,
                  page: undefined,
                });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
            >
              <option>All courses</option>
              {courseOptions.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Batch</span>
            <select
              value={batch}
              onChange={(e) => {
                const v = e.target.value;
                updateLedgerQuery({
                  batch: v === 'All batches' ? undefined : v,
                  page: undefined,
                });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
            >
              <option>All batches</option>
              {batchOptions.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Academic Year</span>
            <select
              value={academicYear}
              onChange={(e) => {
                const v = e.target.value;
                updateLedgerQuery({
                  ay: v === 'All years' ? undefined : v,
                  page: undefined,
                });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
            >
              <option>All years</option>
              {academicYearOptions.map((ay) => (
                <option key={ay} value={ay}>
                  {ay}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Fee Type</span>
            <select
              value={feeType}
              onChange={(e) => {
                const v = e.target.value;
                updateLedgerQuery({
                  type: v === 'All' ? undefined : v,
                  page: undefined,
                });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
            >
              <option value="All">All types</option>
              {FEE_TYPE_OPTIONS.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_1fr_1fr_auto] gap-gutter-sm items-end pt-gutter-sm border-t border-light-outline-variant">
          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Fee Head</span>
            <select
              value={feeHead}
              onChange={(e) => {
                const v = e.target.value;
                updateLedgerQuery({
                  head: v === 'All' ? undefined : v,
                  page: undefined,
                });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
            >
              <option value="All">All fee heads</option>
              {FEE_HEAD_OPTIONS.map((h) => (
                <option key={h} value={h}>
                  {h}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">
              Classification
            </span>
            <select
              value={classificationFilter}
              onChange={(e) => {
                const v = e.target.value;
                updateLedgerQuery({
                  cls: v === 'All' ? undefined : v,
                  page: undefined,
                });
              }}
              aria-label="Filter by receipt classification"
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
            >
              <option value="All">All classifications</option>
              <option value="Live">Live (in-window live capture)</option>
              <option value="Backfilled">Backfilled (in-window resync)</option>
              <option value="Historical">Historical</option>
              <option value="Allocated">Allocated</option>
              <option value="Unallocated">Unallocated</option>
              <option value="Overpaid">Overpaid / Surplus</option>
              <option value="Ignored">Ignored</option>
            </select>
          </label>

          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Student Match</span>
            <select
              value={matchFilter}
              onChange={(e) => {
                const v = e.target.value;
                updateLedgerQuery({
                  matched: v === 'All' ? undefined : v,
                  page: undefined,
                });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
            >
              <option value="All">All receipts</option>
              <option value="Matched">Matched students only</option>
              <option value="Unmatched">Unmatched only</option>
            </select>
          </label>

          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Date From</span>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => {
                updateLedgerQuery({
                  from: e.target.value || undefined,
                  page: undefined,
                });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-mono text-mono-md"
            />
          </label>

          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Date To</span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => {
                updateLedgerQuery({
                  to: e.target.value || undefined,
                  page: undefined,
                });
              }}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-mono text-mono-md"
            />
          </label>

          <button
            type="button"
            disabled={!hasActiveFilters && sortField === 'receiptDate' && sortDir === 'desc' && page === 1}
            onClick={resetFilters}
            className="px-3 py-2 rounded-sm border border-light-outline-variant text-light-primary hover:bg-light-surface-container-low disabled:opacity-50 disabled:cursor-not-allowed font-label text-label-md cursor-pointer whitespace-nowrap"
          >
            Reset filters
          </button>
        </div>

        {/* Ledger Secondary Controls: Show deleted + Bulk Delete */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-light-outline-variant">
          <label className="inline-flex items-center gap-2 font-label text-label-md text-light-on-surface cursor-pointer">
            <input
              type="checkbox"
              checked={showDeleted}
              onChange={(e) => {
                updateLedgerQuery({
                  deleted: e.target.checked ? '1' : undefined,
                  page: undefined,
                });
              }}
            />
            <span>
              Show deleted ({deletedCount})
            </span>
          </label>

          {canManageFees && selectedFeeIds.size > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-label text-label-sm text-light-primary tabular-nums">
                {selectedFeeIds.size} receipt(s) selected
              </span>
              <button
                type="button"
                onClick={() => void openDeletePreviewModal(Array.from(selectedFeeIds))}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-sm bg-red-700 text-white hover:bg-red-800 font-label text-label-sm cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  delete
                </span>
                <span>Delete Selected ({selectedFeeIds.size})</span>
              </button>
              <button
                type="button"
                onClick={() => setSelectedFeeIds(new Set())}
                className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-label text-label-sm text-light-on-surface-variant cursor-pointer"
              >
                Clear Selection
              </button>
            </div>
          )}
        </div>
      </section>

      {semFilter === 'CURRENT' && hiddenByCurrentCount > 0 && (
        <div className="px-4 py-2 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-wrap items-center justify-between gap-2">
          <span className="font-body text-body-sm text-light-on-surface-variant tabular-nums">
            Showing current cycle receipts
            {currentSemesters.size > 0
              ? ` (${Array.from(currentSemesters)
                  .sort((a, b) => a - b)
                  .map((s) => `Sem ${s}`)
                  .join(', ')})`
              : ''}
            . <strong>{hiddenByCurrentCount}</strong> past-semester or historical receipt
            {hiddenByCurrentCount === 1 ? '' : 's'} not shown.
          </span>
          <button
            type="button"
            onClick={() => updateLedgerQuery({ sem: 'ALL', page: undefined })}
            className="px-2.5 py-1 rounded-sm border border-light-outline-variant bg-white text-light-primary hover:bg-light-surface-container font-label text-label-sm cursor-pointer"
          >
            Show All Semesters
          </button>
        </div>
      )}

      {/* Unmatched Notice Strip */}
      {summary.unmatchedCount > 0 && (
        <div className="px-4 py-2.5 rounded-sm bg-warning-container border border-warning/40 text-on-warning-container flex flex-wrap items-center justify-between gap-gutter-sm">
          <span className="font-body text-body-md">
            <strong>{summary.unmatchedCount}</strong> receipt{summary.unmatchedCount === 1 ? ' has' : 's have'} a Roll No. not yet found in the Students directory (highlighted below). Adding or importing the student will match them automatically.
          </span>
          {matchFilter !== 'Unmatched' && (
            <button
              type="button"
              onClick={() => {
                updateLedgerQuery({ matched: 'Unmatched', page: undefined });
              }}
              className="px-2.5 py-1 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer"
            >
              Show unmatched
            </button>
          )}
        </div>
      )}

      {/* Exam Fee Receipts Table */}
      <section
        aria-label="Exam fee receipts"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden"
      >
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                {canManageFees && (
                  <th scope="col" className="px-3 py-2.5 text-center w-9">
                    <input
                      type="checkbox"
                      aria-label="Select all active receipts on this page"
                      checked={
                        pageSlice.some((r) => !r.deletedAt) &&
                        pageSlice.filter((r) => !r.deletedAt).every((r) => selectedFeeIds.has(r.id))
                      }
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setSelectedFeeIds((prev) => {
                          const next = new Set(prev);
                          for (const r of pageSlice) {
                            if (r.deletedAt) continue;
                            if (checked) next.add(r.id);
                            else next.delete(r.id);
                          }
                          return next;
                        });
                      }}
                    />
                  </th>
                )}
                {columns.map((col) => {
                  const isActive = sortField === col.field;
                  const iconName = isActive
                    ? sortDir === 'asc'
                      ? 'arrow_upward'
                      : 'arrow_downward'
                    : 'unfold_more';
                  return (
                    <th
                      key={col.field}
                      scope="col"
                      aria-sort={isActive ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                      className={`px-3 py-2.5 uppercase whitespace-nowrap ${
                        col.align === 'right' ? 'text-right' : 'text-left'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => toggleSort(col.field)}
                        className={`inline-flex items-center gap-1 whitespace-nowrap cursor-pointer ${
                          col.align === 'right' ? 'flex-row-reverse' : ''
                        } ${
                          isActive
                            ? 'text-light-primary font-semibold'
                            : 'text-light-on-surface-variant hover:text-light-on-surface'
                        }`}
                      >
                        <span className="font-label text-label-md">{col.label}</span>
                        <span
                          className={`material-symbols-outlined text-[15px] ${
                            isActive ? 'text-light-primary' : 'text-light-on-surface-variant/70'
                          }`}
                          aria-hidden="true"
                        >
                          {iconName}
                        </span>
                      </button>
                    </th>
                  );
                })}
                <th scope="col" className="px-3 py-2.5 uppercase whitespace-nowrap text-left">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Allocated To
                  </span>
                </th>
                <th scope="col" className="px-3 py-2.5 uppercase whitespace-nowrap text-right">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Actions
                  </span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-light-outline-variant">
              {isLoadingRecords && activeLedgerItems.length === 0 ? (
                <TableSkeletonRows
                  rows={6}
                  cols={canManageFees ? 18 : 17}
                  label="Loading exam fee records..."
                />
              ) : pageSlice.length === 0 ? (
                <tr>
                  <td
                    colSpan={canManageFees ? 18 : 17}
                    className="px-4 py-10 text-center font-body text-body-md text-light-on-surface-variant"
                  >
                    {activeLedgerItems.length === 0
                      ? 'No exam fee receipts have been synced from the fee counter yet.'
                      : 'No exam fee receipts match the selected filters.'}
                  </td>
                </tr>
              ) : (
                pageSlice.map((item) => {
                  const isDeleted = Boolean(item.deletedAt);
                  const isUnmatched = !item.matched;
                  const cls = item.classification || 'Unallocated';
                  const timing = item.timingClassification || 'Historical';
                  const unallocAmt =
                    item.unallocatedAmount !== undefined ? item.unallocatedAmount : item.amount;
                  const clsStyle =
                    cls === 'Allocated'
                      ? 'bg-emerald-50 text-emerald-900 border-emerald-300'
                      : cls === 'Unallocated'
                        ? 'bg-amber-50 text-amber-950 border-amber-300'
                        : cls === 'Ignored'
                          ? 'bg-red-50 text-red-900 border-red-300'
                          : 'bg-slate-100 text-slate-800 border-slate-300';
                  return (
                    <tr
                      key={item.id}
                      data-nav-row-id={item.id}
                      onClick={() => handleRowOpen(item)}
                      title={
                        isDeleted
                          ? `Deleted receipt: ${item.deleteReason || 'No reason'}`
                          : isUnmatched
                            ? 'Roll No not matched to any student record'
                            : 'Click to open student details'
                      }
                      className={`transition-colors duration-state-change ${
                        isDeleted
                          ? 'bg-slate-100/90 text-slate-600'
                          : isUnmatched
                            ? 'bg-warning-container/45 hover:bg-warning-container/70'
                            : 'hover:bg-light-surface-container-low cursor-pointer'
                      }`}
                    >
                      {canManageFees && (
                        <td
                          className="px-3 py-2.5 text-center"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {!isDeleted ? (
                            <input
                              type="checkbox"
                              checked={selectedFeeIds.has(item.id)}
                              aria-label={`Select receipt ${item.receiptNo || item.receiptId}`}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                setSelectedFeeIds((prev) => {
                                  const next = new Set(prev);
                                  if (checked) next.add(item.id);
                                  else next.delete(item.id);
                                  return next;
                                });
                              }}
                            />
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                      )}
                      <td className="px-3 py-2.5 font-mono text-mono-md text-light-primary tabular-nums whitespace-nowrap">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={isDeleted ? 'line-through text-slate-500' : ''}>
                            {item.rollNo || '—'}
                          </span>
                          {item.enteredIdentifierKind === 'aadhaar' && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant text-light-primary font-label text-[11px]">
                              Aadhaar
                            </span>
                          )}
                          {item.entryKind === 'walkin' && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded-xs bg-light-tertiary-container/50 border border-light-tertiary/40 text-light-primary font-label text-[11px]">
                              Walk-in
                            </span>
                          )}
                          {!isDeleted && item.matchStatus === 'conflict' && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded-xs bg-light-error-container border border-light-error/30 text-light-on-error-container font-label text-[11px]">
                              Conflict
                            </span>
                          )}
                          {!isDeleted && item.matchStatus === 'pending_review' && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded-xs bg-warning-container border border-warning/40 text-on-warning-container font-label text-[11px]">
                              Pending Review
                            </span>
                          )}
                          {!isDeleted && item.matchStatus === 'auto_linked' && item.enteredIdentifierKind === 'aadhaar' && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-[11px]">
                              Auto-linked
                            </span>
                          )}
                          {isDeleted && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded-xs bg-red-100 border border-red-300 text-red-900 font-label text-label-sm">
                              Deleted
                            </span>
                          )}
                          {isUnmatched && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded-xs bg-warning-container border border-warning/40 text-on-warning-container font-label text-label-sm">
                              Unmatched
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-body text-body-md text-light-on-surface font-semibold whitespace-nowrap">
                        {item.studentName || '—'}
                      </td>
                      <td className="px-3 py-2.5 font-body text-body-md text-light-on-surface-variant whitespace-nowrap">
                        {item.course || '—'}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-mono-md text-light-on-surface tabular-nums whitespace-nowrap">
                        {item.batch || '—'}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-mono-md text-light-on-surface tabular-nums whitespace-nowrap">
                        {item.academicYear || '—'}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-mono-md text-light-primary tabular-nums whitespace-nowrap">
                        {item.semesters && item.semesters.length > 0
                          ? item.semesters.map((s) => `Sem ${s}`).join(', ')
                          : item.semester
                            ? `Sem ${item.semester}`
                            : '—'}
                      </td>
                      <td className="px-3 py-2.5 font-body text-body-md text-light-on-surface whitespace-nowrap">
                        {item.feeHead}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-xs font-label text-label-md ${
                            item.feeType === 'Regular'
                              ? 'bg-success-container text-on-success-container'
                              : 'bg-warning-container text-on-warning-container'
                          }`}
                        >
                          {item.feeType}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-mono-md text-light-on-surface font-semibold text-right tabular-nums whitespace-nowrap">
                        {formatInr(item.amount)}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        {isDeleted ? (
                          <div className="flex flex-col items-start gap-0.5">
                            <span className="inline-flex items-center px-2 py-0.5 rounded-xs border bg-red-50 text-red-900 border-red-300 font-label text-label-sm">
                              Deleted
                            </span>
                            {item.deleteReason && (
                              <span
                                title={item.deleteReason}
                                className="text-[11px] text-red-800 max-w-[160px] truncate"
                              >
                                {item.deleteReason}
                              </span>
                            )}
                          </div>
                        ) : (
                          <div className="flex flex-col items-start gap-1">
                            <div className="flex items-center gap-1">
                              <span
                                title={item.classificationReason || ''}
                                className={`inline-flex items-center px-2 py-0.5 rounded-xs border font-label text-label-sm ${clsStyle}`}
                              >
                                {cls}
                              </span>
                              {(timing === 'Live' || timing === 'Backfilled' || cls !== timing) && (
                                <span
                                  className={`inline-flex items-center px-1.5 py-0.5 rounded-xs border font-label text-[11px] ${
                                    timing === 'Live'
                                      ? 'bg-light-primary/10 text-light-primary border-light-primary/30'
                                      : timing === 'Backfilled'
                                        ? 'bg-light-tertiary-container/40 text-light-on-tertiary-container border-light-tertiary/50'
                                        : 'bg-slate-100 text-slate-700 border-slate-300'
                                  }`}
                                >
                                  {timing}
                                </span>
                              )}
                            </div>
                            {item.isOverpaid && (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded-xs bg-amber-100 text-amber-950 border border-amber-400 font-label text-[11px] tabular-nums">
                                Overpaid (+{formatInr(unallocAmt)} unalloc)
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-mono-md text-light-on-surface-variant tabular-nums whitespace-nowrap">
                        {item.receiptNo || '—'}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-mono-md text-light-on-surface-variant tabular-nums whitespace-nowrap">
                        {item.receiptDate || '—'}
                      </td>
                      <td className="px-3 py-2.5 font-body text-body-md text-light-on-surface-variant whitespace-nowrap">
                        {item.paymentMode || '—'}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-mono-md text-light-on-surface-variant tabular-nums whitespace-nowrap">
                        {item.paymentRef || '—'}
                      </td>
                      <td className="px-3 py-2.5 font-body text-body-md text-light-on-surface-variant whitespace-nowrap">
                        {item.counter || '—'}
                      </td>
                      <td className="px-3 py-2.5 font-body text-body-sm text-light-on-surface min-w-[230px]">
                        {isDeleted ? (
                          <div className="text-[12px] text-red-900">
                            Deleted by <strong>{item.deletedBy || 'staff'}</strong>
                            {item.deletedAt
                              ? ` on ${new Date(item.deletedAt).toLocaleDateString('en-IN')}`
                              : ''}
                            {item.deleteReason ? ` · ${item.deleteReason}` : ''}
                          </div>
                        ) : item.allocations && item.allocations.length > 0 ? (
                          <div className="flex flex-col gap-1">
                            {item.allocations.map((alloc) => (
                              <div
                                key={alloc.id}
                                title={alloc.notes || ''}
                                className="text-[12px] leading-snug"
                              >
                                <span className="font-medium text-light-primary">
                                  {stripBbaFromText(alloc.notificationTitle)}
                                </span>{' '}
                                · {alloc.kind} Sem {alloc.semester} ·{' '}
                                <span className="font-mono tabular-nums">
                                  {formatInr(alloc.allocatedAmount)}
                                </span>{' '}
                                <span
                                  className={`inline-block ml-0.5 px-1.5 py-0.2 rounded-xs border font-label text-[10px] uppercase tracking-wide ${
                                    alloc.matchMode === 'manual'
                                      ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                                      : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                  }`}
                                >
                                  {alloc.matchMode === 'manual' ? 'manual' : 'auto'}
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <span className="text-light-on-surface-variant text-[12px]">
                            {item.classificationReason || '—'}
                          </span>
                        )}
                      </td>
                      <td
                        className="px-3 py-2.5 text-right whitespace-nowrap"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {isDeleted ? (
                          canManageFees ? (
                            <button
                              type="button"
                              onClick={() => {
                                setRestoreReason('');
                                setRestoreModal(item);
                              }}
                              className="px-2.5 py-1 rounded-xs bg-emerald-700 text-white hover:bg-emerald-800 font-label text-[11px] cursor-pointer"
                            >
                              Restore
                            </button>
                          ) : (
                            <span className="text-light-on-surface-variant">—</span>
                          )
                        ) : canEdit || canManageFees ? (
                          <div className="flex flex-col items-end gap-1">
                            {canEdit && item.matched && item.matchedStudentId && unallocAmt > 0.009 && (
                              <button
                                type="button"
                                onClick={() => void openAttachOrMoveModal('attach', item)}
                                className="px-2 py-0.5 rounded-xs bg-light-primary text-light-on-primary font-label text-[11px] hover:bg-light-primary-container cursor-pointer"
                              >
                                Attach
                              </button>
                            )}
                            {canEdit &&
                              item.allocations &&
                              item.allocations.map((alloc) => (
                                <div key={`act-${alloc.id}`} className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void openAttachOrMoveModal('move', item, alloc)
                                    }
                                    className="px-2 py-0.5 rounded-xs border border-light-outline-variant bg-white text-light-primary hover:bg-light-surface-container-low font-label text-[11px] cursor-pointer"
                                  >
                                    Move
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => openUnlinkModal(item, alloc)}
                                    className="px-2 py-0.5 rounded-xs border border-amber-400 bg-amber-50 text-amber-900 hover:bg-amber-100 font-label text-[11px] cursor-pointer"
                                  >
                                    Unlink
                                  </button>
                                </div>
                              ))}
                            {canEdit &&
                              item.matched &&
                              (item.enteredIdentifierKind === 'aadhaar' || Boolean(item.matchReviewId)) && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setUnlinkMatchReason('');
                                    setUnlinkMatchFee(item);
                                  }}
                                  className="px-2 py-0.5 rounded-xs border border-amber-400 bg-amber-50 text-amber-950 hover:bg-amber-100 font-label text-[11px] cursor-pointer"
                                >
                                  Unlink Match
                                </button>
                              )}
                            {canManageFees && (
                              <button
                                type="button"
                                onClick={() => void openDeletePreviewModal([item.id])}
                                className="px-2 py-0.5 rounded-xs border border-red-300 bg-red-50 text-red-800 hover:bg-red-100 font-label text-[11px] cursor-pointer"
                              >
                                Delete
                              </button>
                            )}
                          </div>
                        ) : (
                          <span className="text-light-on-surface-variant">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <footer className="px-4 py-3 border-t border-light-outline-variant bg-light-surface-container-low flex flex-wrap items-center justify-between gap-gutter-md">
          <span className="font-body text-body-md text-light-on-surface-variant tabular-nums">
            Showing {sortedFiltered.length === 0 ? 0 : (safePage - 1) * PAGE_SIZE + 1}–
            {Math.min(safePage * PAGE_SIZE, sortedFiltered.length)} of {sortedFiltered.length} receipt
            {sortedFiltered.length === 1 ? '' : 's'}
          </span>
          <div className="flex items-center gap-gutter-sm">
            <span className="font-label text-label-md text-light-on-surface-variant tabular-nums">
              Page {safePage} of {totalPages}
            </span>
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => {
                const nextP = Math.max(1, safePage - 1);
                updateLedgerQuery({ page: nextP <= 1 ? undefined : String(nextP) });
              }}
              className="px-3 py-1 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container disabled:bg-light-surface-container disabled:text-light-on-surface-variant disabled:cursor-not-allowed font-label text-label-md cursor-pointer"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => {
                const nextP = Math.min(totalPages, safePage + 1);
                updateLedgerQuery({ page: nextP <= 1 ? undefined : String(nextP) });
              }}
              className="px-3 py-1 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container disabled:bg-light-surface-container disabled:text-light-on-surface-variant disabled:cursor-not-allowed font-label text-label-md cursor-pointer"
            >
              Next
            </button>
          </div>
        </footer>
      </section>
        </>
      )}

      {/* Attach / Move / Unlink Allocation Modal */}
      {allocModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSubmitAllocModal}
            className="w-full max-w-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3.5"
          >
            <div className="flex items-start justify-between border-b border-light-outline-variant pb-2.5">
              <div>
                <h3 className="font-title text-title-md text-light-primary">
                  {allocModal.mode === 'attach'
                    ? 'Attach Receipt to Exam Registration'
                    : allocModal.mode === 'move'
                      ? 'Move Fee Allocation'
                      : 'Unlink Fee Allocation'}
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Receipt <span className="font-mono">{allocModal.fee.receiptNo || allocModal.fee.receiptId}</span> ({allocModal.fee.receiptDate || 'No date'}) · Roll No{' '}
                  <span className="font-mono">{allocModal.fee.rollNo}</span> ·{' '}
                  {allocModal.fee.studentName}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAllocModal(null)}
                className="text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2 p-2.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-body text-body-sm tabular-nums">
              <div>
                <div className="text-[11px] text-light-on-surface-variant">Receipt Amount</div>
                <div className="font-semibold">{formatInr(allocModal.fee.amount)}</div>
              </div>
              <div>
                <div className="text-[11px] text-light-on-surface-variant">Allocated</div>
                <div className="font-semibold">{formatInr(allocModal.fee.allocatedAmount ?? 0)}</div>
              </div>
              <div>
                <div className="text-[11px] text-light-on-surface-variant">Unallocated</div>
                <div className="font-semibold text-light-primary">
                  {formatInr(
                    allocModal.fee.unallocatedAmount !== undefined
                      ? allocModal.fee.unallocatedAmount
                      : allocModal.fee.amount,
                  )}
                </div>
              </div>
            </div>

            {allocModal.allocation && (
              <div className="px-3 py-2 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-body text-body-sm">
                <strong>Current Allocation:</strong> {allocModal.allocation.notificationTitle} ·{' '}
                {allocModal.allocation.kind} Sem {allocModal.allocation.semester} ·{' '}
                <span className="font-mono">{formatInr(allocModal.allocation.allocatedAmount)}</span>
              </div>
            )}

            {(allocModal.mode === 'attach' || allocModal.mode === 'move') && (
              <div className="flex flex-col gap-1.5">
                <span className="font-label text-label-md">Target Registration *</span>
                {loadingTargets ? (
                  <div className="px-3 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-low font-body text-body-sm text-light-on-surface-variant">
                    Loading available registrations for student...
                  </div>
                ) : visibleAllocTargets.length === 0 ? (
                  <div className="px-3 py-2 rounded-sm border border-amber-300 bg-amber-50 font-body text-body-sm text-amber-950">
                    {closedTargetsCount > 0
                      ? `No open exam registrations found for this student (${closedTargetsCount} closed notification component(s) hidden by default).`
                      : 'No eligible exam registrations found for this student.'}
                  </div>
                ) : (
                  <select
                    value={selectedTargetRegId}
                    onChange={(e) => {
                      const regId = e.target.value;
                      setSelectedTargetRegId(regId);
                      if (allocModal.mode === 'attach') {
                        const tgt = allocTargets.find((t) => t.registrationId === regId);
                        const unalloc = Number(
                          (allocModal.fee.unallocatedAmount !== undefined
                            ? allocModal.fee.unallocatedAmount
                            : allocModal.fee.amount
                          ).toFixed(2),
                        );
                        if (tgt) {
                          const suggested =
                            tgt.balance > 0 ? Math.min(unalloc, tgt.balance) : unalloc;
                          setAllocAmount(String(Number(suggested.toFixed(2))));
                        }
                      }
                    }}
                    className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                  >
                    {visibleAllocTargets.map((t) => (
                      <option key={t.registrationId} value={t.registrationId}>
                        {t.notificationTitle} [{t.notificationStatus.toUpperCase()}] · {t.kind} Sem{' '}
                        {t.semester} · Due {formatInr(t.feeDue)} · Paid {formatInr(t.feePaid)} · Bal{' '}
                        {formatInr(t.balance)}
                      </option>
                    ))}
                  </select>
                )}
                {!loadingTargets && closedTargetsCount > 0 && (
                  <label className="flex items-center gap-2 text-body-sm text-light-on-surface-variant cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={showClosedTargets}
                      onChange={(e) => {
                        const nextShow = e.target.checked;
                        setShowClosedTargets(nextShow);
                        if (!nextShow && selectedTargetOption?.notificationStatus === 'closed') {
                          const fallback = allocTargets.find(
                            (t) => t.notificationStatus !== 'closed',
                          );
                          setSelectedTargetRegId(fallback ? fallback.registrationId : '');
                        }
                      }}
                    />
                    <span>
                      Show closed notifications ({closedTargetsCount}) — admin override only
                    </span>
                  </label>
                )}
              </div>
            )}

            {selectedTargetOption?.hasIssuedAck && (
              <div className="px-3 py-2 rounded-xs bg-amber-50 border border-amber-400 font-body text-body-sm text-amber-950">
                Note: This registration already has an <strong>Issued Acknowledgement</strong>. Verify before modifying fee allocations.
              </div>
            )}

            {allocModal.mode === 'attach' && (
              <label className="flex flex-col gap-1">
                <span className="font-label text-label-md">Amount to Allocate (₹) *</span>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  max={
                    allocModal.fee.unallocatedAmount !== undefined
                      ? allocModal.fee.unallocatedAmount
                      : allocModal.fee.amount
                  }
                  required
                  value={allocAmount}
                  onChange={(e) => setAllocAmount(e.target.value)}
                  className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-mono text-mono-md"
                />
              </label>
            )}

            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Mandatory Reason *</span>
              <input
                type="text"
                required
                value={allocReason}
                onChange={(e) => setAllocReason(e.target.value)}
                placeholder="e.g. Manual mapping approved per fee counter verification"
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
              />
            </label>

            {allocNeedsClosedConfirm && (
              <label className="flex items-start gap-2 p-2.5 rounded-xs bg-amber-50 border border-amber-400 font-body text-body-sm text-amber-950 cursor-pointer">
                <input
                  type="checkbox"
                  checked={confirmClosedAdj}
                  onChange={(e) => setConfirmClosedAdj(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  Confirm adjustment on a <strong>CLOSED</strong> exam notification (audit logged).
                </span>
              </label>
            )}

            <div className="flex justify-end gap-2 pt-2 border-t border-light-outline-variant">
              <button
                type="button"
                onClick={() => setAllocModal(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={
                  savingAlloc ||
                  ((allocModal.mode === 'attach' || allocModal.mode === 'move') &&
                    (loadingTargets || !selectedTargetRegId))
                }
                className={`px-4 py-1.5 rounded-sm font-label text-label-md cursor-pointer disabled:opacity-50 ${
                  allocModal.mode === 'unlink'
                    ? 'bg-red-700 text-white'
                    : 'bg-light-primary text-light-on-primary'
                }`}
              >
                {savingAlloc
                  ? 'Saving...'
                  : allocModal.mode === 'attach'
                    ? 'Attach Payment'
                    : allocModal.mode === 'move'
                      ? 'Move Allocation'
                      : 'Confirm Unlink'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Soft-Delete Receipt Preview & Confirmation Modal */}
      {deleteModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Delete Fee Counter Receipt Confirmation"
          className="fixed inset-0 z-50 bg-black/55 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleConfirmSoftDelete}
            className="w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-sm bg-light-surface-container-lowest border-2 border-[#002147] p-5 flex flex-col gap-3.5"
          >
            <div className="flex items-start justify-between border-b border-light-outline-variant pb-2.5 gap-3">
              <div>
                <h3 className="font-title text-title-md text-light-primary">
                  {deleteModal.ids.length === 1
                    ? 'Delete Fee Counter Receipt'
                    : `Delete ${deleteModal.ids.length} Fee Counter Receipts`}
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Soft-deletes the receipt(s), creates sync tombstones so Fee Counter Resync skips them, and unlinks any active allocations.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDeleteModal(null)}
                className="text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            {deleteModal.loading ? (
              <div className="p-6 text-center font-body text-body-sm text-light-on-surface-variant">
                Calculating allocation, student status, and acknowledgement impact...
              </div>
            ) : deleteModal.error ? (
              <div className="p-3 rounded-xs bg-red-50 border border-red-300 text-red-900 font-body text-body-sm">
                {deleteModal.error}
              </div>
            ) : deleteModal.preview ? (
              <>
                {/* Selected Receipts List */}
                <div className="border border-light-outline-variant rounded-xs overflow-hidden">
                  <div className="px-3 py-1.5 bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-primary">
                    Receipts to Delete ({deleteModal.preview.receiptCount})
                  </div>
                  <div className="max-h-36 overflow-y-auto">
                    <table className="w-full text-left border-collapse font-body text-body-sm">
                      <tbody className="divide-y divide-light-outline-variant">
                        {deleteModal.preview.receipts.map((r) => (
                          <tr key={r.id}>
                            <td className="px-3 py-1.5 font-mono text-light-primary">
                              {r.receiptNo || r.receiptId}
                            </td>
                            <td className="px-3 py-1.5 font-mono tabular-nums">
                              {r.receiptDate || '—'}
                            </td>
                            <td className="px-3 py-1.5 font-mono">{r.rollNo}</td>
                            <td className="px-3 py-1.5">{r.studentName}</td>
                            <td className="px-3 py-1.5">{r.feeHead}</td>
                            <td className="px-3 py-1.5 text-right font-mono tabular-nums font-semibold">
                              {formatInr(r.amount)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Printed Receipt / Issued Acknowledgement Warning */}
                {deleteModal.preview.impactedAcknowledgements.length > 0 && (
                  <div
                    role="alert"
                    className="p-3.5 rounded-xs bg-red-50 border-2 border-red-400 text-red-950 flex flex-col gap-2"
                  >
                    <div className="flex items-center gap-2 font-label text-label-md text-red-900">
                      <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
                        warning
                      </span>
                      <span>
                        Printed-Receipt Warning: {deleteModal.preview.impactedAcknowledgements.length} Issued Acknowledgement(s) Will Be VOIDED
                      </span>
                    </div>
                    <p className="font-body text-body-sm text-red-900">
                      Deleting this receipt unlinks its payment allocation and marks the printed acknowledgement(s) below as <strong>Voided</strong> immediately (public verification URL will show VOIDED). Underpaid students will be flagged as <em>Acknowledgement voided - payment missing</em>.
                    </p>
                    <ul className="divide-y divide-red-200 border border-red-200 bg-white rounded-xs font-body text-body-sm">
                      {deleteModal.preview.impactedAcknowledgements.map((a) => (
                        <li
                          key={a.acknowledgementId}
                          className="px-3 py-1.5 flex flex-wrap items-center justify-between gap-2"
                        >
                          <span>
                            <strong className="font-mono text-red-900">{a.acknowledgementNo}</strong>
                            {a.isPartial ? ' (Partial)' : ''} · {a.rollNo} · {a.fullName}
                          </span>
                          <span className="text-xs text-red-800">{a.notificationTitle}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Affected Students Before -> After Impact */}
                {deleteModal.preview.affectedStudents.length > 0 ? (
                  <div className="border border-light-outline-variant rounded-xs overflow-hidden">
                    <div className="px-3 py-1.5 bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-primary">
                      Affected Candidate Balances ({deleteModal.preview.affectedStudents.length})
                    </div>
                    <div className="max-h-44 overflow-y-auto">
                      <table className="w-full text-left border-collapse font-body text-body-sm">
                        <thead className="bg-light-surface-container-low/60 border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant">
                          <tr>
                            <th className="px-2.5 py-1.5">Student</th>
                            <th className="px-2.5 py-1.5">Notification</th>
                            <th className="px-2.5 py-1.5 text-right">Due</th>
                            <th className="px-2.5 py-1.5 text-right">Paid (Before → After)</th>
                            <th className="px-2.5 py-1.5">Status Change</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-light-outline-variant">
                          {deleteModal.preview.affectedStudents.map((s) => (
                            <tr key={`${s.notificationId}-${s.studentId}`}>
                              <td className="px-2.5 py-1.5">
                                <span className="font-mono text-light-primary mr-1">{s.rollNo}</span>
                                {s.fullName}
                              </td>
                              <td className="px-2.5 py-1.5 text-xs">{s.notificationTitle}</td>
                              <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">
                                {formatInr(s.feeDue)}
                              </td>
                              <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">
                                {formatInr(s.beforeFeePaid)} →{' '}
                                <strong className="text-red-800">{formatInr(s.afterFeePaid)}</strong>
                              </td>
                              <td className="px-2.5 py-1.5 font-label text-label-sm">
                                {s.beforeStatus} →{' '}
                                <strong
                                  className={
                                    s.afterStatus === 'Not Paid'
                                      ? 'text-red-800'
                                      : 'text-emerald-800'
                                  }
                                >
                                  {s.afterStatus}
                                </strong>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : (
                  <div className="px-3 py-2 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-body text-body-sm text-light-on-surface-variant">
                    This receipt currently has {deleteModal.preview.affectedAllocationsCount} active allocation(s). Deleting it will tombstone it from future Fee Counter syncs.
                  </div>
                )}

                <label className="flex flex-col gap-1">
                  <span className="font-label text-label-md">Mandatory Delete Reason *</span>
                  <input
                    type="text"
                    required
                    value={deleteReason}
                    onChange={(e) => setDeleteReason(e.target.value)}
                    placeholder="e.g. Duplicate fee counter entry / cancelled DD / wrong student receipt"
                    className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                  />
                </label>

                {deleteModal.preview.requiresTypedReceiptNo && (
                  <label className="flex flex-col gap-1 p-3 rounded-xs bg-red-50/60 border border-red-300">
                    <span className="font-label text-label-sm text-red-950">
                      Type <strong className="font-mono select-all">{deleteModal.preview.expectedConfirmValue}</strong> to confirm voiding linked acknowledgement(s) *
                    </span>
                    <input
                      type="text"
                      required
                      value={deleteTypedConfirm}
                      onChange={(e) => setDeleteTypedConfirm(e.target.value)}
                      placeholder={deleteModal.preview.expectedConfirmValue}
                      className="px-3 py-2 rounded-sm border border-red-300 bg-white font-mono text-body-sm"
                    />
                  </label>
                )}
              </>
            ) : null}

            <div className="flex justify-end gap-2 pt-2 border-t border-light-outline-variant">
              <button
                type="button"
                onClick={() => setDeleteModal(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={
                  deletingFees ||
                  deleteModal.loading ||
                  !deleteModal.preview ||
                  !deleteReason.trim() ||
                  (deleteModal.preview.requiresTypedReceiptNo &&
                    deleteTypedConfirm.trim().toLowerCase() !==
                      deleteModal.preview.expectedConfirmValue.trim().toLowerCase())
                }
                className="px-4 py-1.5 rounded-sm bg-red-700 text-white font-label text-label-md cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {deletingFees
                  ? 'Deleting...'
                  : deleteModal.ids.length === 1
                    ? 'Confirm Delete Receipt'
                    : `Confirm Delete (${deleteModal.ids.length})`}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Restore Deleted Receipt Modal */}
      {restoreModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Restore Fee Counter Receipt"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleConfirmRestore}
            className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3"
          >
            <div className="flex items-start justify-between border-b border-light-outline-variant pb-2">
              <h3 className="font-title text-title-md text-light-primary">
                Restore Deleted Fee Receipt
              </h3>
              <button
                type="button"
                onClick={() => setRestoreModal(null)}
                className="text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              Restore <strong className="font-mono">{restoreModal.receiptNo || restoreModal.receiptId}</strong> ({formatInr(restoreModal.amount)}, {restoreModal.rollNo}) and deactivate its sync tombstone. Any acknowledgements that were previously voided will <strong>remain Voided</strong> until manually reissued.
            </p>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Mandatory Restore Reason *</span>
              <input
                type="text"
                required
                value={restoreReason}
                onChange={(e) => setRestoreReason(e.target.value)}
                placeholder="e.g. Verified valid payment with accounts counter"
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setRestoreModal(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={restoringFee || !restoreReason.trim()}
                className="px-4 py-1.5 rounded-sm bg-emerald-700 text-white font-label text-label-md cursor-pointer disabled:opacity-50"
              >
                {restoringFee ? 'Restoring...' : 'Confirm Restore'}
              </button>
            </div>
          </form>
        </div>
      )}
      {/* Reject Fee Match Review Modal */}
      {rejectModalReview && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Reject Match Suggestion"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleConfirmRejectReview}
            className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-red-400 p-5 flex flex-col gap-3"
          >
            <div className="flex items-start justify-between border-b border-light-outline-variant pb-2">
              <h3 className="font-title text-title-md text-red-900">Reject Suggested Match</h3>
              <button
                type="button"
                onClick={() => setRejectModalReview(null)}
                className="text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              Mark receipt <strong className="font-mono">{rejectModalReview.receiptNo || rejectModalReview.receiptId}</strong> ({rejectModalReview.enteredMasked}) as rejected so it is excluded from suggested candidates.
            </p>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Mandatory Reason *</span>
              <input
                type="text"
                required
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                placeholder="e.g. Receipt belongs to a different person / fee counter error"
                className="px-3 py-2 rounded-sm border border-red-300 bg-white font-body text-body-sm"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setRejectModalReview(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={reviewActionBusyId === rejectModalReview.id || !rejectReason.trim()}
                className="px-4 py-1.5 rounded-sm bg-red-700 text-white font-label text-label-md cursor-pointer disabled:opacity-50"
              >
                {reviewActionBusyId === rejectModalReview.id ? 'Rejecting...' : 'Confirm Reject'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Create New Student From Aadhaar Fee Review Modal */}
      {createStudentReview && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Create Student from Fee Receipt"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleCreateStudentSubmit}
            className="w-full max-w-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3"
          >
            <div className="flex items-start justify-between border-b border-light-outline-variant pb-2">
              <div>
                <h3 className="font-title text-title-md text-light-primary">
                  Create Student from Fee Receipt
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Links Aadhaar <span className="font-mono">{createStudentReview.enteredMasked}</span> to a new first-year profile (Register No pending).
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCreateStudentReview(null)}
                className="text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="flex flex-col gap-1">
                <span className="font-label text-label-sm">Admission Number *</span>
                <input
                  type="text"
                  required
                  value={newStuForm.admissionNo}
                  onChange={(e) => setNewStuForm((p) => ({ ...p, admissionNo: e.target.value }))}
                  placeholder="e.g. RGIL/2025/001"
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-mono text-body-sm"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-label text-label-sm">Full Name *</span>
                <input
                  type="text"
                  required
                  value={newStuForm.fullName}
                  onChange={(e) => setNewStuForm((p) => ({ ...p, fullName: e.target.value }))}
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-label text-label-sm">Father&apos;s Name</span>
                <input
                  type="text"
                  value={newStuForm.fatherName}
                  onChange={(e) => setNewStuForm((p) => ({ ...p, fatherName: e.target.value }))}
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-label text-label-sm">Mobile</span>
                <input
                  type="text"
                  value={newStuForm.mobile}
                  onChange={(e) => setNewStuForm((p) => ({ ...p, mobile: e.target.value }))}
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-mono text-body-sm"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-label text-label-sm">Course</span>
                <select
                  value={newStuForm.course}
                  onChange={(e) => {
                    const nextCourse = e.target.value;
                    setNewStuForm((p) => ({
                      ...p,
                      course: nextCourse,
                      batch: defaultBatchForCourse(nextCourse),
                    }));
                  }}
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                >
                  <option value="LL.B. (3-Year)">LL.B. (3-Year)</option>
                  <option value="B.A. LL.B. (5-Year)">B.A. LL.B. (5-Year)</option>
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-label text-label-sm">Batch</span>
                <select
                  value={newStuForm.batch}
                  onChange={(e) => setNewStuForm((p) => ({ ...p, batch: e.target.value }))}
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                >
                  {generateBatchOptionsForCourse(newStuForm.course, newStuForm.batch ? [newStuForm.batch] : []).map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-label text-label-sm">Date of Birth</span>
                <input
                  type="text"
                  value={newStuForm.dob}
                  onChange={(e) => setNewStuForm((p) => ({ ...p, dob: e.target.value }))}
                  placeholder="DD/MM/YYYY"
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-label text-label-sm">Gender</span>
                <select
                  value={newStuForm.gender}
                  onChange={(e) => setNewStuForm((p) => ({ ...p, gender: e.target.value }))}
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                >
                  <option value="">Not specified</option>
                  <option value="Male">Male</option>
                  <option value="Female">Female</option>
                  <option value="Other">Other</option>
                </select>
              </label>
              <label className="flex flex-col gap-1 sm:col-span-2">
                <span className="font-label text-label-sm">Aadhaar Consent Note</span>
                <input
                  type="text"
                  value={newStuForm.aadhaarConsentNote}
                  onChange={(e) => setNewStuForm((p) => ({ ...p, aadhaarConsentNote: e.target.value }))}
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                />
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-light-outline-variant">
              <button
                type="button"
                onClick={() => setCreateStudentReview(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={reviewActionBusyId === createStudentReview.id}
                className="px-4 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-50"
              >
                {reviewActionBusyId === createStudentReview.id ? 'Creating...' : 'Create & Link Student'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 1-Click Unlink Student Match Modal */}
      {unlinkMatchFee && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Unlink Student Match"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleConfirmUnlinkMatch}
            className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-amber-400 p-5 flex flex-col gap-3"
          >
            <div className="flex items-start justify-between border-b border-light-outline-variant pb-2">
              <h3 className="font-title text-title-md text-light-primary">Unlink Student Match</h3>
              <button
                type="button"
                onClick={() => setUnlinkMatchFee(null)}
                className="text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              Unlinking receipt <strong className="font-mono">{unlinkMatchFee.receiptNo || unlinkMatchFee.receiptId}</strong> ({unlinkMatchFee.rollNo}) removes any active notification allocations and moves the receipt back to the <strong>Review Matches</strong> queue.
            </p>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Reason (optional)</span>
              <input
                type="text"
                value={unlinkMatchReason}
                onChange={(e) => setUnlinkMatchReason(e.target.value)}
                placeholder="e.g. Linked to wrong student due to counter typo"
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setUnlinkMatchFee(null)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={unlinkingMatch}
                className="px-4 py-1.5 rounded-sm bg-amber-700 text-white font-label text-label-md cursor-pointer disabled:opacity-50"
              >
                {unlinkingMatch ? 'Unlinking...' : 'Confirm Unlink'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
