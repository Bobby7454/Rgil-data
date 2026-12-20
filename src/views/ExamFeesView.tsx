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
import type { ExamFeeHead, ExamFeeRecord, ExamFeeType } from '../types/academic';
import { exportExamFeesCsv, exportExamFeesExcel } from '../utils/spreadsheet';

const PAGE_SIZE = 15;
const VALID_FEE_TYPES = ['All', 'Regular', 'Supplementary'] as const;
const VALID_FEE_HEADS = ['All', 'Exam Fee', 'UG Exam Fee', 'UG Supply Fee'] as const;
const VALID_MATCH_FILTERS = ['All', 'Matched', 'Unmatched'] as const;
const VALID_SORT_FIELDS = [
  'rollNo',
  'studentName',
  'course',
  'batch',
  'academicYear',
  'feeHead',
  'feeType',
  'amount',
  'receiptNo',
  'receiptDate',
  'paymentMode',
  'paymentRef',
  'counter',
] as const;
const VALID_SORT_DIRS = ['asc', 'desc'] as const;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type ExamFeeSortField =
  | 'rollNo'
  | 'studentName'
  | 'course'
  | 'batch'
  | 'academicYear'
  | 'feeHead'
  | 'feeType'
  | 'amount'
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
    examFees,
    examFeesLastSynced,
    examFeesError,
    refreshExamFees,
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
  const feeType: 'All' | ExamFeeType = parseEnumParam(qObj.type, VALID_FEE_TYPES, 'All');
  const feeHead: 'All' | ExamFeeHead = parseEnumParam(qObj.head, VALID_FEE_HEADS, 'All');
  const matchFilter: 'All' | 'Matched' | 'Unmatched' = parseEnumParam(
    qObj.matched,
    VALID_MATCH_FILTERS,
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

  const [refreshing, setRefreshing] = useState(false);

  const updateLedgerQuery = useCallback(
    (patch: Record<string, string | number | boolean | null | undefined>) => {
      if (!isLedgerRoute) return;
      updateRouteQuery({ ...qObj, ...patch });
    },
    [isLedgerRoute, qObj, updateRouteQuery],
  );

  useRouteRestoration({
    routeKey: 'exams/fee-ledger',
    ready: !(isLoadingRecords && examFees.length === 0),
    historyState,
    navigationNonce,
    onConsumeHighlight: consumeRowHighlight,
  });

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshExamFees();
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
    for (const item of examFees) {
      const canonical = normProgramme(item.course, item.rollNo);
      if (canonical) set.add(canonical);
    }
    return Array.from(set).sort();
  }, [examFees]);

  const batchOptions = useMemo(() => {
    const set = new Set<string>();
    for (const item of examFees) {
      const itemCourse = normProgramme(item.course, item.rollNo);
      if (course !== 'All courses' && itemCourse !== course) continue;
      const b = normalizeBatchLabel(item.batch, itemCourse, item.rollNo);
      if (b) set.add(b);
    }
    return Array.from(set).sort().reverse();
  }, [examFees, course]);

  const academicYearOptions = useMemo(() => {
    const set = new Set<string>();
    for (const item of examFees) {
      const ay = normalizeAcademicYear(item.academicYear, item.receiptDate);
      if (ay) set.add(ay);
    }
    return Array.from(set).sort().reverse();
  }, [examFees]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return examFees.filter((item) => {
      const itemCourse = normProgramme(item.course, item.rollNo);
      const itemBatch = normalizeBatchLabel(item.batch, itemCourse, item.rollNo);
      const itemAy = normalizeAcademicYear(item.academicYear, item.receiptDate);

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
      if (dateFrom && (!item.receiptDate || item.receiptDate < dateFrom)) return false;
      if (dateTo && (!item.receiptDate || item.receiptDate > dateTo)) return false;
      return true;
    });
  }, [academicYear, batch, course, dateFrom, dateTo, examFees, feeHead, feeType, matchFilter, search]);

  const sortedFiltered = useMemo(() => {
    const list = [...filtered];
    const dir = sortDir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      switch (sortField) {
        case 'amount':
          return (Number(a.amount || 0) - Number(b.amount || 0)) * dir;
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
  }, [filtered, sortDir, sortField]);

  const summary = useMemo(() => {
    let totalAmount = 0;
    let regularAmount = 0;
    let regularCount = 0;
    let supplementaryAmount = 0;
    let supplementaryCount = 0;
    let unmatchedCount = 0;
    const paidRolls = new Set<string>();

    for (const item of filtered) {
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
      totalCount: filtered.length,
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
      feeType !== 'All' ||
      feeHead !== 'All' ||
      matchFilter !== 'All' ||
      dateFrom ||
      dateTo,
  );

  const resetFilters = () => {
    setSearchInput('');
    resetRouteFilters('exams/fee-ledger');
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
    { field: 'feeHead', label: 'Fee Head' },
    { field: 'feeType', label: 'Type' },
    { field: 'amount', label: 'Amount', align: 'right' },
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
                <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                  sync
                </span>
                <span>Last synced: {formatSyncTimestamp(examFeesLastSynced)}</span>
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
                <button
                  type="button"
                  disabled={sortedFiltered.length === 0}
                  onClick={() => exportExamFeesCsv(sortedFiltered)}
                  className="inline-flex items-center gap-gutter-xs px-3 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                    csv
                  </span>
                  <span className="font-label text-label-md whitespace-nowrap">Export CSV</span>
                </button>
                <button
                  type="button"
                  disabled={sortedFiltered.length === 0}
                  onClick={() => exportExamFeesExcel(sortedFiltered)}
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
              <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                sync
              </span>
              <span>Last synced: {formatSyncTimestamp(examFeesLastSynced)}</span>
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
                <button
                  type="button"
                  disabled={sortedFiltered.length === 0}
                  onClick={() => exportExamFeesCsv(sortedFiltered)}
                  className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
                    csv
                  </span>
                  <span className="font-label text-label-md whitespace-nowrap">Export CSV</span>
                </button>
                <button
                  type="button"
                  disabled={sortedFiltered.length === 0}
                  onClick={() => exportExamFeesExcel(sortedFiltered)}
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
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-gutter-sm items-end">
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

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_1fr_auto] gap-gutter-sm items-end pt-gutter-sm border-t border-light-outline-variant">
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
      </section>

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
              </tr>
            </thead>
            <tbody className="divide-y divide-light-outline-variant">
              {isLoadingRecords && examFees.length === 0 ? (
                <TableSkeletonRows rows={6} cols={13} label="Loading exam fee records..." />
              ) : pageSlice.length === 0 ? (
                <tr>
                  <td
                    colSpan={13}
                    className="px-4 py-10 text-center font-body text-body-md text-light-on-surface-variant"
                  >
                    {examFees.length === 0
                      ? 'No exam fee receipts have been synced from the fee counter yet.'
                      : 'No exam fee receipts match the selected filters.'}
                  </td>
                </tr>
              ) : (
                pageSlice.map((item) => {
                  const isUnmatched = !item.matched;
                  return (
                    <tr
                      key={item.id}
                      data-nav-row-id={item.id}
                      onClick={() => handleRowOpen(item)}
                      title={
                        isUnmatched
                          ? 'Roll No not matched to any student record'
                          : 'Click to open student details'
                      }
                      className={`transition-colors duration-state-change ${
                        isUnmatched
                          ? 'bg-warning-container/45 hover:bg-warning-container/70'
                          : 'hover:bg-light-surface-container-low cursor-pointer'
                      }`}
                    >
                      <td className="px-3 py-2.5 font-mono text-mono-md text-light-primary tabular-nums whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span>{item.rollNo || '—'}</span>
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
    </div>
  );
};
