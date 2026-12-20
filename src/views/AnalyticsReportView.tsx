import React, { useMemo, useState } from 'react';
import { ChevronRight, Download, RefreshCw } from 'lucide-react';
import { DashboardLoadingSkeleton } from '../components/RecordsLoadingState';
import { useRecords } from '../context/RecordsContext';
import { useRouteRestoration } from '../hooks/useRouteRestoration';
import { parseEnumParam } from '../utils/navigationState';
import { generateBatchOptions } from '../data/aknuCatalog';
import type { StudentRecord } from '../types/academic';
import { exportFullWorkbook } from '../utils/spreadsheet';

type AnalyticsScope = 'studying' | 'passed_out' | 'all';
const VALID_SCOPES: readonly AnalyticsScope[] = ['studying', 'passed_out', 'all'] as const;

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const MONTH_SHORT = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Parses the expected graduation/end year from batch labels such as
 * "2024–27", "2024-2029", "2021–24", etc.
 */
function parseBatchEndYear(batch: string): number | null {
  const m = String(batch || '')
    .trim()
    .match(/(20\d{2})\s*[-–—/]\s*(\d{2,4})/);
  if (!m) return null;
  const startYear = Number(m[1]);
  const rawEnd = m[2];
  const endYear = rawEnd.length === 2 ? Math.floor(startYear / 100) * 100 + Number(rawEnd) : Number(rawEnd);
  return Number.isFinite(endYear) ? endYear : null;
}

/**
 * Determines whether a non-discontinued RGIL student belongs to a completed / passed-out cohort.
 * Indian law academic years conclude in May–June, so batches whose end year is before the
 * current academic cycle (or students marked Final / completed all semesters) are Passed Out.
 */
function isPassedOutStudent(s: StudentRecord, nowYear: number, nowMonth: number): boolean {
  if (s.status === 'Final') return true;
  if (s.totalSemesters > 0 && s.semestersEntered >= s.totalSemesters && s.arrearsCount === 0) {
    return true;
  }
  const endYear = parseBatchEndYear(s.batch);
  if (endYear !== null) {
    if (endYear < nowYear) return true;
    if (endYear === nowYear && nowMonth >= 7) return true;
  }
  return false;
}

export const AnalyticsReportView: React.FC = () => {
  const {
    activeStudents,
    results,
    isLoadingRecords,
    currentRoute,
    historyState,
    navigationNonce,
    navigate,
    updateRouteQuery,
    consumeRowHighlight,
    resetRouteFilters,
    runAknuSync,
    hasPermission,
  } = useRecords();
  const canExport = hasPermission('canExport');
  const canAknuSync = hasPermission('canAknuSync');
  const [refreshing, setRefreshing] = useState(false);

  const qObj = useMemo(
    () => (currentRoute.routeKey === 'analytics' ? currentRoute.query : {}),
    [currentRoute.routeKey, currentRoute.query],
  );
  const scope: AnalyticsScope = parseEnumParam(qObj.scope, VALID_SCOPES, 'studying');

  useRouteRestoration({
    routeKey: 'analytics',
    ready: !(isLoadingRecords && activeStudents.length === 0),
    historyState,
    navigationNonce,
    onConsumeHighlight: consumeRowHighlight,
  });

  const now = useMemo(() => new Date(), []);
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1; // 1–12
  const currentMonthName = MONTH_NAMES[currentMonth - 1];
  const currentMonthShort = MONTH_SHORT[currentMonth - 1];

  // Strictly exclude Discontinued students from all analytics;
  // once readmitted (status !== 'Discontinued'), students automatically re-enter analytics.
  const eligibleStudents = useMemo(
    () => activeStudents.filter((s) => s.status !== 'Discontinued'),
    [activeStudents],
  );

  const studyingStudents = useMemo(
    () => eligibleStudents.filter((s) => !isPassedOutStudent(s, currentYear, currentMonth)),
    [eligibleStudents, currentYear, currentMonth],
  );

  const passedOutStudents = useMemo(
    () => eligibleStudents.filter((s) => isPassedOutStudent(s, currentYear, currentMonth)),
    [eligibleStudents, currentYear, currentMonth],
  );

  const scopedStudents = useMemo(() => {
    if (scope === 'studying') return studyingStudents;
    if (scope === 'passed_out') return passedOutStudents;
    return eligibleStudents;
  }, [scope, studyingStudents, passedOutStudents, eligibleStudents]);

  // Filter examination results strictly to students in the active analytics scope (never Discontinued)
  const scopedResults = useMemo(() => {
    const idSet = new Set(scopedStudents.map((s) => s.id));
    const regSet = new Set(scopedStudents.map((s) => s.regNo));
    return results.filter((r) => idSet.has(r.studentId) || regSet.has(r.regNo));
  }, [results, scopedStudents]);

  const scopedMetrics = useMemo(() => {
    const total = scopedStudents.length;
    const pendingArrears = scopedStudents.filter((s) => s.arrearsCount > 0 || s.status === 'Arrears').length;
    const clearedAll = Math.max(0, total - pendingArrears);
    const readmitted = scopedStudents.filter(
      (s) => Boolean(s.readmissionOrderNo) || s.transferStatus === 'Readmitted',
    ).length;

    const totalPapers = scopedResults.length;
    const passedPapers = scopedResults.filter((r) => r.status === 'Pass').length;
    const paperPassRate = totalPapers > 0 ? `${((passedPapers / totalPapers) * 100).toFixed(1)}%` : '0.0%';

    const ranked = scopedStudents.filter((s) => s.cgpa > 0);
    const avgCgpa =
      ranked.length > 0
        ? (ranked.reduce((sum, s) => sum + s.cgpa, 0) / ranked.length).toFixed(2)
        : '0.00';

    const correctionsCount = scopedStudents.filter((s) => Boolean(s.flaggedIssue)).length;
    const dataHealthPct =
      total > 0 ? `${(((total - correctionsCount) / total) * 100).toFixed(1)}%` : '100%';

    return {
      total,
      clearedAll,
      pendingArrears,
      readmitted,
      totalPapers,
      passedPapers,
      paperPassRate,
      avgCgpa,
      rankedStudentsCount: ranked.length,
      correctionsCount,
      dataHealthPct,
    };
  }, [scopedStudents, scopedResults]);

  const scopedMonthBirthdays = useMemo(
    () =>
      scopedStudents
        .filter(
          (s) =>
            s.dobMonth === currentMonth ||
            (s.dob && s.dob.toLowerCase().includes(currentMonthShort)),
        )
        .sort((a, b) => (a.dobDay ?? 99) - (b.dobDay ?? 99)),
    [scopedStudents, currentMonth, currentMonthShort],
  );

  const clearance = useMemo(() => {
    const passed = scopedResults.filter((r) => r.status === 'Pass');
    const reg = passed.filter((r) => r.clearedThrough === 'Regular').length;
    const supp = passed.filter((r) => r.clearedThrough === 'Supplementary').length;
    const reval = passed.filter((r) => r.clearedThrough === 'Revaluation').length;
    if (passed.length === 0) {
      return {
        total: 0,
        reg: 0,
        supp: 0,
        reval: 0,
        regPct: 0,
        suppPct: 0,
        revalPct: 0,
      };
    }
    const total = passed.length;
    const regPct = Number(((reg / total) * 100).toFixed(1));
    const suppPct = Number(((supp / total) * 100).toFixed(1));
    const revalPct = Number(Math.max(0, 100 - regPct - suppPct).toFixed(1));
    return {
      total,
      reg,
      supp,
      reval,
      regPct,
      suppPct,
      revalPct,
    };
  }, [scopedResults]);

  const semesterPassTrend = useMemo(() => {
    const bySem = new Map<number, { total: number; passed: number }>();
    for (const r of scopedResults) {
      const entry = bySem.get(r.semester) || { total: 0, passed: 0 };
      entry.total++;
      if (r.status === 'Pass') entry.passed++;
      bySem.set(r.semester, entry);
    }
    const sorted = Array.from(bySem.entries())
      .filter(([, v]) => v.total > 0)
      .sort((a, b) => a[0] - b[0]);
    if (sorted.length === 0) return [];
    const spanX = sorted.length === 1 ? 0 : 360 / (sorted.length - 1);
    return sorted.map(([sem, stats], idx) => {
      const pct = Math.round((stats.passed / stats.total) * 100);
      const x = sorted.length === 1 ? 236 : Math.round(56 + idx * spanX);
      const y = Number((125 - (pct / 100) * 105).toFixed(1));
      return { x, y, pct, label: `${pct}%`, sem: `Sem ${sem}` };
    });
  }, [scopedResults]);

  const hardestPapers = useMemo(() => {
    const bySubject = new Map<string, { total: number; failed: number }>();
    for (const r of scopedResults) {
      const title = r.subject || r.paperCode;
      if (!title) continue;
      const entry = bySubject.get(title) || { total: 0, failed: 0 };
      entry.total++;
      if (r.status !== 'Pass') entry.failed++;
      bySubject.set(title, entry);
    }
    return Array.from(bySubject.entries())
      .filter(([, v]) => v.failed > 0 && v.total > 0)
      .map(([title, v]) => {
        const pct = Math.round((v.failed / v.total) * 100);
        const severe = pct >= 22;
        return {
          title,
          pct,
          failed: v.failed,
          total: v.total,
          bar: severe ? 'bg-light-error' : 'bg-warning',
          text: severe ? 'text-light-error' : 'text-warning',
        };
      })
      .sort((a, b) => b.pct - a.pct || b.failed - a.failed)
      .slice(0, 5);
  }, [scopedResults]);

  const countGroup = (
    extractor: (s: StudentRecord) => string,
    preferredOrder: string[],
  ) => {
    const map = new Map<string, number>();
    for (const s of scopedStudents) {
      const k = extractor(s);
      if (k) map.set(k, (map.get(k) || 0) + 1);
    }
    const keys = Array.from(new Set([...preferredOrder, ...Array.from(map.keys())])).filter((k) =>
      scopedStudents.length === 0 ? preferredOrder.includes(k) : (map.get(k) || 0) > 0,
    );
    const items = (keys.length > 0 ? keys : preferredOrder).map((label) => ({
      label,
      count: map.get(label) || 0,
    }));
    const maxCount = Math.max(...items.map((i) => i.count), 1);
    return items.map((i) => ({
      ...i,
      widthPct: i.count > 0 ? Math.max(4, Math.round((i.count / maxCount) * 100)) : 0,
    }));
  };

  const casteStats = useMemo(
    () => countGroup((s) => s.caste, ['OC', 'BC-B', 'SC', 'BC-A', 'BC-D', 'ST']),
    [scopedStudents],
  );

  const districtStats = useMemo(
    () =>
      countGroup(
        (s) => s.district,
        ['Kakinada', 'East Godavari', 'Konaseema', 'West Godavari', 'Visakhapatnam', 'Anakapalli'],
      ),
    [scopedStudents],
  );

  const admissionStats = useMemo(
    () =>
      countGroup(
        (s) => s.admissionCategory,
        ['LAWCET Convener', 'Management Quota', 'Spot Admission', 'EWS Quota'],
      ),
    [scopedStudents],
  );

  const batchStats = useMemo(() => {
    const observed = Array.from(new Set(scopedStudents.map((s) => s.batch).filter(Boolean))).sort((a, b) =>
      b.localeCompare(a),
    );
    const preferred = observed.length > 0 ? observed : generateBatchOptions([]).slice(0, 5);
    return countGroup((s) => s.batch, preferred);
  }, [scopedStudents]);

  const scholarshipStats = useMemo(
    () =>
      countGroup(
        (s) => s.scholarship,
        ['Post-Matric (JVD)', 'Self-Financed', 'Merit / Bar Council'],
      ),
    [scopedStudents],
  );

  const bloodStats = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of scopedStudents) {
      map.set(s.bloodGroup, (map.get(s.bloodGroup) || 0) + 1);
    }
    return [
      { label: 'O+', count: map.get('O+') || 0 },
      { label: 'B+', count: map.get('B+') || 0 },
      { label: 'A+', count: map.get('A+') || 0 },
      { label: 'AB+', count: map.get('AB+') || 0 },
      { label: 'O-', count: map.get('O-') || 0 },
      { label: 'B- / A-', count: (map.get('B-') || 0) + (map.get('A-') || 0) },
    ];
  }, [scopedStudents]);

  const statusBreakdown = useMemo(() => {
    const total = scopedStudents.length || 1;
    const provisional = scopedStudents.filter((s) => s.status === 'Provisional').length;
    const arrears = scopedStudents.filter((s) => s.status === 'Arrears').length;
    const finalCount = scopedStudents.filter((s) => s.status === 'Final').length;

    const items = [
      {
        status: 'Provisional' as const,
        label: 'Provisional (Continuing)',
        count: provisional,
        bar: 'bg-light-primary',
        text: 'text-light-primary',
      },
      {
        status: 'Arrears' as const,
        label: 'With Arrears',
        count: arrears,
        bar: 'bg-warning',
        text: 'text-warning',
      },
      {
        status: 'Final' as const,
        label: 'Final / Completed',
        count: finalCount,
        bar: 'bg-success',
        text: 'text-success',
      },
    ];

    return {
      items: items.map((item) => ({
        ...item,
        pct: scopedStudents.length > 0 ? Number(((item.count / total) * 100).toFixed(1)) : 0,
      })),
    };
  }, [scopedStudents]);

  const programmeBreakdown = useMemo(() => {
    const map = new Map<
      string,
      { course: string; count: number; allClear: number; cgpaSum: number; cgpaCount: number; female: number }
    >();
    for (const s of scopedStudents) {
      const course = s.course || 'Unspecified';
      const entry = map.get(course) || {
        course,
        count: 0,
        allClear: 0,
        cgpaSum: 0,
        cgpaCount: 0,
        female: 0,
      };
      entry.count++;
      if (s.arrearsCount === 0 && s.status !== 'Arrears') entry.allClear++;
      if (s.cgpa > 0) {
        entry.cgpaSum += s.cgpa;
        entry.cgpaCount++;
      }
      if (s.gender === 'Female') entry.female++;
      map.set(course, entry);
    }
    const list = Array.from(map.values()).sort((a, b) => b.count - a.count || a.course.localeCompare(b.course));
    const maxCount = Math.max(...list.map((i) => i.count), 1);
    return list.map((item) => ({
      course: item.course,
      count: item.count,
      avgCgpa: item.cgpaCount > 0 ? (item.cgpaSum / item.cgpaCount).toFixed(2) : '—',
      clearPct: item.count > 0 ? Math.round((item.allClear / item.count) * 100) : 0,
      femaleCount: item.female,
      widthPct: Math.max(8, Math.round((item.count / maxCount) * 100)),
    }));
  }, [scopedStudents]);

  const scopeLabel =
    scope === 'studying'
      ? 'Currently studying'
      : scope === 'passed_out'
        ? 'Passed out'
        : 'All RGIL students';

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await runAknuSync('All courses', 'All batches', 'All of them');
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="flex flex-col gap-gutter-md">
      {/* Page Header */}
      <header className="flex flex-col md:flex-row md:items-center md:justify-between gap-gutter-md pb-gutter-sm border-b border-light-outline-variant">
        <div>
          <div className="flex items-center gap-gutter-xs text-light-on-surface-variant mb-1">
            <button
              type="button"
              onClick={() => navigate('dashboard')}
              className="font-label text-label-md hover:text-light-primary cursor-pointer"
            >
              Dashboard
            </button>
            <ChevronRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span className="font-label text-label-md text-light-primary">
              Analytics Report
            </span>
          </div>
          <h1 className="font-headline text-headline-lg text-light-on-surface text-balance">
            Analytics Report
          </h1>
          <p className="font-body text-body-md text-light-on-surface-variant text-pretty">
            {isLoadingRecords && activeStudents.length === 0
              ? 'Loading institutional analytics from RGIL server...'
              : `${scopeLabel}: ${scopedMetrics.total} RGIL student${scopedMetrics.total === 1 ? '' : 's'} · Discontinued students are excluded unless readmitted.`}
          </p>
        </div>

        {(canExport || canAknuSync) && (
          <div className="flex flex-wrap items-center gap-gutter-sm">
            {canExport && (
              <button
                type="button"
                onClick={() => exportFullWorkbook(scopedStudents, scopedResults)}
                className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary transition-colors duration-state-change ease-state-change cursor-pointer shrink-0"
              >
                <Download className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span className="font-label text-label-lg whitespace-nowrap">Export summary</span>
              </button>
            )}

            {canAknuSync && (
              <button
                type="button"
                disabled={refreshing}
                onClick={handleRefresh}
                className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary transition-colors duration-state-change ease-state-change cursor-pointer disabled:opacity-60 shrink-0"
              >
                <RefreshCw className={`w-4 h-4 shrink-0 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span className="font-label text-label-lg whitespace-nowrap">
                  {refreshing ? 'Refreshing...' : 'Refresh AKNU stats'}
                </span>
              </button>
            )}
          </div>
        )}
      </header>

      {isLoadingRecords && activeStudents.length === 0 ? (
        <DashboardLoadingSkeleton />
      ) : (
        <>
      {/* Cohort Scope Switcher */}
      <section
        aria-label="Analytics cohort scope"
        className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm"
      >
        <div
          role="tablist"
          aria-label="Student cohort scope"
          className="inline-flex flex-wrap items-center p-1 rounded-sm bg-light-surface-container-low border border-light-outline-variant gap-1 w-fit"
        >
          {(
            [
              { key: 'studying', label: 'Currently Studying', count: studyingStudents.length },
              { key: 'passed_out', label: 'Passed Out', count: passedOutStudents.length },
              { key: 'all', label: 'All RGIL Students', count: eligibleStudents.length },
            ] as const
          ).map((tab) => {
            const active = scope === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() =>
                  updateRouteQuery({
                    ...qObj,
                    scope: tab.key === 'studying' ? undefined : tab.key,
                  })
                }
                className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-xs font-label text-label-md transition-colors duration-state-change cursor-pointer ${
                  active
                    ? 'bg-light-primary text-light-on-primary'
                    : 'text-light-on-surface-variant hover:text-light-on-surface hover:bg-light-surface-container'
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`font-mono text-mono-sm tabular-nums ${
                    active ? 'text-light-on-primary/90' : 'text-light-on-surface-variant'
                  }`}
                >
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-gutter-sm">
          {scope !== 'studying' && (
            <button
              type="button"
              onClick={() => resetRouteFilters('analytics')}
              className="px-2.5 py-1 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container-low font-label text-label-sm cursor-pointer"
            >
              Reset filters
            </button>
          )}
          <span className="font-body text-body-sm text-light-on-surface-variant">
            {scopedMetrics.readmitted > 0
              ? `Includes ${scopedMetrics.readmitted} readmitted RGIL student${scopedMetrics.readmitted === 1 ? '' : 's'} in this view`
              : 'Readmitted students automatically appear once reinstated'}
          </span>
        </div>
      </section>

      {/* Top 5-Metric Strip */}
      <section
        aria-label="Analytics highlights"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-gutter-md items-stretch"
      >
        <button
          type="button"
          onClick={() => navigate('students')}
          className="text-left bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm hover:border-light-primary hover:bg-light-surface-container-low transition-colors duration-state-change cursor-pointer"
        >
          <header className="flex items-center justify-between gap-gutter-sm w-full">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              {scopeLabel}
            </span>
            <span className="material-symbols-outlined text-light-primary text-[20px]" aria-hidden="true">
              groups
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-gutter-sm w-full">
            <span className="font-headline text-headline-lg text-light-on-surface tabular-nums">
              {scopedMetrics.total}
            </span>
            <span className="font-label text-label-md text-success">
              {scopedMetrics.clearedAll} all clear
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => navigate('results')}
          className="text-left bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm hover:border-light-primary hover:bg-light-surface-container-low transition-colors duration-state-change cursor-pointer"
        >
          <header className="flex items-center justify-between gap-gutter-sm w-full">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              Paper pass rate
            </span>
            <span className="material-symbols-outlined text-success text-[20px]" aria-hidden="true">
              check_circle
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-gutter-sm w-full">
            <span className="font-headline text-headline-lg text-light-on-surface tabular-nums">
              {scopedMetrics.paperPassRate}
            </span>
            <span className="font-label text-label-md text-light-on-surface-variant">
              {scopedMetrics.passedPapers.toLocaleString()} passed
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => navigate('students')}
          className="text-left bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm hover:border-light-primary hover:bg-light-surface-container-low transition-colors duration-state-change cursor-pointer"
        >
          <header className="flex items-center justify-between gap-gutter-sm w-full">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              Average CGPA
            </span>
            <span className="material-symbols-outlined text-light-primary text-[20px]" aria-hidden="true">
              workspace_premium
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-gutter-sm w-full">
            <span className="font-headline text-headline-lg text-light-on-surface tabular-nums">
              {scopedMetrics.avgCgpa}
            </span>
            <span className="font-label text-label-md text-light-on-surface-variant">
              {scopedMetrics.rankedStudentsCount} ranked
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => navigate('students', { preset: { birthMonth: currentMonth } })}
          className="text-left bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm hover:border-light-primary hover:bg-light-surface-container-low transition-colors duration-state-change cursor-pointer"
        >
          <header className="flex items-center justify-between gap-gutter-sm w-full">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              Birthdays in {currentMonthName}
            </span>
            <span className="material-symbols-outlined text-light-tertiary text-[20px]" aria-hidden="true">
              cake
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-gutter-sm w-full">
            <span className="font-headline text-headline-lg text-light-on-surface tabular-nums">
              {scopedMonthBirthdays.length}
            </span>
            <span className="font-label text-label-md text-light-tertiary">
              View student list
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => navigate('corrections')}
          className="text-left bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm hover:border-light-primary hover:bg-light-surface-container-low transition-colors duration-state-change cursor-pointer"
        >
          <header className="flex items-center justify-between gap-gutter-sm w-full">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              Data health
            </span>
            <span className="material-symbols-outlined text-light-secondary text-[20px]" aria-hidden="true">
              verified_user
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-gutter-sm w-full">
            <span className="font-headline text-headline-lg text-light-on-surface tabular-nums">
              {scopedMetrics.dataHealthPct}
            </span>
            <span className="font-label text-label-md text-light-error">
              {scopedMetrics.correctionsCount} to fix
            </span>
          </div>
        </button>
      </section>

      {/* Row 0: Academic Status Overview & Programme Distribution */}
      <section
        aria-label="Academic status and programme breakdown"
        className="grid grid-cols-1 lg:grid-cols-2 gap-gutter-md items-stretch"
      >
        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md h-full">
          <header className="flex items-center justify-between gap-gutter-sm">
            <div>
              <h2 className="font-title text-title-md text-light-on-surface">
                Academic status overview
              </h2>
              <p className="font-body text-body-md text-light-on-surface-variant">
                Distribution across {scopedMetrics.total} {scopeLabel.toLowerCase()} · {scopedMetrics.readmitted} readmitted via official order
              </p>
            </div>
            <span className="material-symbols-outlined text-light-primary text-[20px]" aria-hidden="true">
              groups
            </span>
          </header>

          <div className="flex flex-col gap-gutter-sm">
            {statusBreakdown.items.map((item) => (
              <button
                key={item.status}
                type="button"
                onClick={() => navigate('students', { preset: { status: item.status } })}
                className="grid grid-cols-[170px_1fr_84px] items-center gap-gutter-sm text-left py-1 px-1.5 -mx-1.5 rounded-xs hover:bg-light-surface-container-low transition-colors duration-state-change cursor-pointer"
              >
                <span className="font-body text-body-md text-light-on-surface truncate">
                  {item.label}
                </span>
                <div className="h-2.5 rounded-xs bg-light-surface-container-high overflow-hidden">
                  <div
                    className={`h-full ${item.bar} rounded-xs`}
                    style={{ width: `${item.count > 0 ? Math.max(4, item.pct) : 0}%` }}
                  />
                </div>
                <span className={`font-mono text-mono-md ${item.text} text-right tabular-nums whitespace-nowrap`}>
                  {item.count} ({item.pct}%)
                </span>
              </button>
            ))}
          </div>
        </article>

        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col justify-between gap-gutter-md h-full">
          <div className="flex flex-col gap-gutter-sm">
            <header className="flex items-center justify-between gap-gutter-sm">
              <div>
                <h2 className="font-title text-title-md text-light-on-surface">
                  Programme breakdown
                </h2>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  Strength, average CGPA, and all-clear rate by law programme
                </p>
              </div>
              <span className="material-symbols-outlined text-light-secondary text-[20px]" aria-hidden="true">
                school
              </span>
            </header>

            {programmeBreakdown.length === 0 ? (
              <p className="py-6 text-center font-body text-body-md text-light-on-surface-variant">
                No students in this scope yet. Switch scope above or add student records.
              </p>
            ) : (
              <div className="flex flex-col gap-gutter-sm">
                {programmeBreakdown.map((item) => (
                  <button
                    key={item.course}
                    type="button"
                    onClick={() => navigate('students', { preset: { course: item.course } })}
                    className="flex flex-col gap-1 text-left py-1.5 px-2 -mx-2 rounded-xs hover:bg-light-surface-container-low transition-colors duration-state-change cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-gutter-sm">
                      <span className="font-body text-body-md text-light-on-surface font-medium truncate">
                        {item.course}
                      </span>
                      <span className="font-mono text-mono-sm text-light-on-surface-variant tabular-nums whitespace-nowrap">
                        {item.count} students · Avg CGPA {item.avgCgpa} · {item.clearPct}% clear
                      </span>
                    </div>
                    <div className="h-2 rounded-xs bg-light-surface-container-high overflow-hidden">
                      <div
                        className="h-full bg-light-primary rounded-xs"
                        style={{ width: `${item.widthPct}%` }}
                      />
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          <footer className="pt-gutter-sm border-t border-light-outline-variant flex items-center justify-between gap-gutter-sm">
            <span className="font-body text-body-md text-light-on-surface-variant">
              Only active &amp; completed RGIL cohorts are included in analytics
            </span>
            <button
              type="button"
              onClick={() => navigate('students')}
              className="font-label text-label-md text-light-primary hover:underline shrink-0 cursor-pointer"
            >
              Open student directory
            </button>
          </footer>
        </article>
      </section>

      {/* Row 1: Examination Performance */}
      <section
        aria-label="Examination performance analytics"
        className="grid grid-cols-1 lg:grid-cols-2 gap-gutter-md items-stretch"
      >
        {/* How Papers Were Cleared */}
        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md h-full">
          <header className="flex items-center justify-between gap-gutter-sm">
            <div>
              <h2 className="font-title text-title-md text-light-on-surface">
                How papers were cleared
              </h2>
              <p className="font-body text-body-md text-light-on-surface-variant">
                {clearance.total.toLocaleString()} passed papers by examination mode
              </p>
            </div>
            <span className="material-symbols-outlined text-light-primary text-[20px]" aria-hidden="true">
              donut_large
            </span>
          </header>

          <div className="flex flex-col sm:flex-row items-center gap-gutter-lg">
            <svg viewBox="0 0 42 42" className="w-36 h-36 shrink-0" role="img" aria-label="Papers cleared breakdown">
              <circle r="15.9155" cx="21" cy="21" fill="transparent" stroke="#EAE7EB" strokeWidth="5" />
              <circle
                r="15.9155"
                cx="21"
                cy="21"
                fill="transparent"
                stroke="#292E52"
                strokeWidth="5"
                strokeDasharray={`${clearance.regPct} ${100 - clearance.regPct}`}
                strokeDashoffset="25"
              />
              <circle
                r="15.9155"
                cx="21"
                cy="21"
                fill="transparent"
                stroke="#8A5A00"
                strokeWidth="5"
                strokeDasharray={`${clearance.suppPct} ${100 - clearance.suppPct}`}
                strokeDashoffset={String(25 - clearance.regPct)}
              />
              <circle
                r="15.9155"
                cx="21"
                cy="21"
                fill="transparent"
                stroke="#1E6F50"
                strokeWidth="5"
                strokeDasharray={`${clearance.revalPct} ${100 - clearance.revalPct}`}
                strokeDashoffset={String(25 - clearance.regPct - clearance.suppPct)}
              />
              <text x="21" y="20.5" textAnchor="middle" fill="#1B1B1E" fontSize="6" fontWeight="700">
                {clearance.total.toLocaleString()}
              </text>
              <text x="21" y="25.5" textAnchor="middle" fill="#46464E" fontSize="2.8" fontWeight="600">
                PASSED
              </text>
            </svg>

            <div className="flex-1 w-full flex flex-col gap-gutter-sm">
              <div className="flex items-center justify-between gap-gutter-sm py-1.5 border-b border-light-outline-variant">
                <span className="flex items-center gap-gutter-sm">
                  <span className="w-3 h-3 rounded-xs bg-light-primary shrink-0" />
                  <span className="font-body text-body-md text-light-on-surface">Regular</span>
                </span>
                <span className="font-mono text-mono-md text-light-on-surface tabular-nums">
                  {clearance.reg.toLocaleString()} ({clearance.regPct}%)
                </span>
              </div>
              <div className="flex items-center justify-between gap-gutter-sm py-1.5 border-b border-light-outline-variant">
                <span className="flex items-center gap-gutter-sm">
                  <span className="w-3 h-3 rounded-xs bg-warning shrink-0" />
                  <span className="font-body text-body-md text-light-on-surface">Supplementary</span>
                </span>
                <span className="font-mono text-mono-md text-light-on-surface tabular-nums">
                  {clearance.supp.toLocaleString()} ({clearance.suppPct}%)
                </span>
              </div>
              <div className="flex items-center justify-between gap-gutter-sm py-1.5">
                <span className="flex items-center gap-gutter-sm">
                  <span className="w-3 h-3 rounded-xs bg-success shrink-0" />
                  <span className="font-body text-body-md text-light-on-surface">Revaluation</span>
                </span>
                <span className="font-mono text-mono-md text-light-on-surface tabular-nums">
                  {clearance.reval.toLocaleString()} ({clearance.revalPct}%)
                </span>
              </div>
            </div>
          </div>
        </article>

        {/* Pass Rate by Semester */}
        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md h-full">
          <header className="flex items-center justify-between gap-gutter-sm">
            <div>
              <h2 className="font-title text-title-md text-light-on-surface">
                Pass rate by semester
              </h2>
              <p className="font-body text-body-md text-light-on-surface-variant">
                Percentage of papers cleared per semester
              </p>
            </div>
            <span className="material-symbols-outlined text-light-secondary text-[20px]" aria-hidden="true">
              trending_up
            </span>
          </header>

          {semesterPassTrend.length === 0 ? (
            <div className="flex-1 flex items-center justify-center py-8 text-center font-body text-body-md text-light-on-surface-variant">
              No semester results available in this scope yet. Upload or fetch AKNU results to plot pass rates.
            </div>
          ) : (
            <svg viewBox="0 0 440 165" className="w-full h-auto" role="img" aria-label="Pass rate by semester trend">
              <defs>
                <linearGradient id="semFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#386472" stopOpacity="0.18" />
                  <stop offset="100%" stopColor="#386472" stopOpacity="0" />
                </linearGradient>
              </defs>
              <line x1="36" x2="420" y1="20" y2="20" stroke="#EAE7EB" strokeDasharray="3 3" />
              <text x="28" y="23" textAnchor="end" fill="#46464E" fontSize="10">100%</text>
              <line x1="36" x2="420" y1="72.5" y2="72.5" stroke="#EAE7EB" strokeDasharray="3 3" />
              <text x="28" y="75.5" textAnchor="end" fill="#46464E" fontSize="10">50%</text>
              <line x1="36" x2="420" y1="125" y2="125" stroke="#C7C5CF" />
              <text x="28" y="128" textAnchor="end" fill="#46464E" fontSize="10">0%</text>
              {semesterPassTrend.length > 1 && (
                <>
                  <path
                    d={`M${semesterPassTrend[0].x},${semesterPassTrend[0].y} ${semesterPassTrend
                      .slice(1)
                      .map((pt) => `L${pt.x},${pt.y}`)
                      .join(' ')} L${semesterPassTrend[semesterPassTrend.length - 1].x},125 L${semesterPassTrend[0].x},125 Z`}
                    fill="url(#semFill)"
                  />
                  <path
                    d={`M${semesterPassTrend[0].x},${semesterPassTrend[0].y} ${semesterPassTrend
                      .slice(1)
                      .map((pt) => `L${pt.x},${pt.y}`)
                      .join(' ')}`}
                    fill="none"
                    stroke="#386472"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </>
              )}
              {semesterPassTrend.map((pt) => (
                <g key={pt.sem}>
                  <circle cx={pt.x} cy={pt.y} r="4" fill="#FFFFFF" stroke="#386472" strokeWidth="2.5" />
                  <text x={pt.x} y={Math.max(12, pt.y - 9)} textAnchor="middle" fill="#1B1B1E" fontSize="10" fontWeight="700">
                    {pt.label}
                  </text>
                  <text x={pt.x} y="144" textAnchor="middle" fill="#46464E" fontSize="10">
                    {pt.sem}
                  </text>
                </g>
              ))}
            </svg>
          )}
        </article>
      </section>

      {/* Row 2: Hardest Papers & Monthly Birthdays */}
      <section
        aria-label="Paper difficulty and monthly birthdays"
        className="grid grid-cols-1 lg:grid-cols-2 gap-gutter-md items-stretch"
      >
        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md h-full">
          <header className="flex items-center justify-between gap-gutter-sm">
            <div>
              <h2 className="font-title text-title-md text-light-on-surface">
                Hardest papers
              </h2>
              <p className="font-body text-body-md text-light-on-surface-variant">
                Highest failure rate across recorded attempts
              </p>
            </div>
            <span className="material-symbols-outlined text-light-error text-[20px]" aria-hidden="true">
              warning
            </span>
          </header>

          <div className="flex flex-col gap-gutter-sm">
            {hardestPapers.length === 0 ? (
              <p className="py-6 text-center font-body text-body-md text-light-on-surface-variant">
                No failed or absent paper attempts recorded in this scope yet.
              </p>
            ) : (
              hardestPapers.map((p) => (
                <div key={p.title} className="grid grid-cols-[1fr_140px_48px] items-center gap-gutter-sm">
                  <span className="font-body text-body-md text-light-on-surface truncate" title={p.title}>
                    {p.title}
                  </span>
                  <div className="h-2.5 rounded-xs bg-light-surface-container-high overflow-hidden">
                    <div className={`h-full ${p.bar} rounded-xs`} style={{ width: `${p.pct}%` }} />
                  </div>
                  <span className={`font-mono text-mono-md ${p.text} text-right tabular-nums`}>
                    {p.pct}%
                  </span>
                </div>
              ))
            )}
          </div>
        </article>

        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col justify-between gap-gutter-md h-full">
          <div className="flex flex-col gap-gutter-sm">
            <header className="flex items-center justify-between gap-gutter-sm">
              <div>
                <h2 className="font-title text-title-md text-light-on-surface">
                  Birthdays in {currentMonthName}
                </h2>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  {scopedMonthBirthdays.length} student{scopedMonthBirthdays.length === 1 ? '' : 's'} celebrating this month
                </p>
              </div>
              <span className="material-symbols-outlined text-light-tertiary text-[20px]" aria-hidden="true">
                cake
              </span>
            </header>

            {scopedMonthBirthdays.length === 0 ? (
              <p className="py-6 text-center font-body text-body-md text-light-on-surface-variant">
                No birthdays recorded in {currentMonthName} for this scope.
              </p>
            ) : (
              <div className="divide-y divide-light-outline-variant">
                {scopedMonthBirthdays.slice(0, 3).map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    data-nav-row-id={st.id}
                    onClick={() =>
                      navigate('student-details', {
                        studentId: st.id,
                        rowId: st.id,
                        peerStudentIds: scopedMonthBirthdays.map((s) => s.id),
                      })
                    }
                    className="w-full py-2 flex items-center justify-between gap-gutter-sm hover:bg-light-surface-container-low px-1.5 rounded-xs transition-colors duration-state-change text-left cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="font-body text-body-md text-light-on-surface truncate">
                        {st.fullName}
                      </div>
                      <div className="font-mono text-mono-md text-light-on-surface-variant">
                        {st.regNo} · {st.course.replace(' (5-Year)', '')}
                      </div>
                    </div>
                    <span className="font-mono text-mono-md text-light-primary tabular-nums shrink-0">
                      {st.dob.slice(0, 6)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <footer className="pt-gutter-sm border-t border-light-outline-variant flex items-center justify-between gap-gutter-sm">
            <span className="font-body text-body-md text-light-on-surface-variant">
              Showing next {Math.min(3, scopedMonthBirthdays.length)} of {scopedMonthBirthdays.length} in {currentMonthName}
            </span>
            <button
              type="button"
              onClick={() => navigate('students', { preset: { birthMonth: currentMonth } })}
              className="font-label text-label-md text-light-primary hover:underline shrink-0 cursor-pointer"
            >
              View all {scopedMonthBirthdays.length}
            </button>
          </footer>
        </article>
      </section>

      {/* Row 3: Demographics (Caste, District, Admission Category) */}
      <section
        aria-label="Student demographic breakdowns"
        className="grid grid-cols-1 md:grid-cols-3 gap-gutter-md items-stretch"
      >
        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm h-full">
          <header className="flex items-center justify-between gap-gutter-sm">
            <h2 className="font-title text-title-md text-light-on-surface">Caste</h2>
            <span className="material-symbols-outlined text-light-primary text-[20px]" aria-hidden="true">
              diversity_3
            </span>
          </header>
          <div className="flex flex-col gap-gutter-xs">
            {casteStats.map((item) => (
              <div key={item.label} className="grid grid-cols-[80px_1fr_40px] items-center gap-gutter-sm">
                <span className="font-body text-body-md text-light-on-surface">{item.label}</span>
                <div className="h-2 rounded-xs bg-light-surface-container-high overflow-hidden">
                  <div className="h-full bg-light-primary rounded-xs" style={{ width: `${item.widthPct}%` }} />
                </div>
                <span className="font-mono text-mono-md text-light-on-surface text-right tabular-nums">
                  {item.count}
                </span>
              </div>
            ))}
          </div>
        </article>

        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm h-full">
          <header className="flex items-center justify-between gap-gutter-sm">
            <h2 className="font-title text-title-md text-light-on-surface">District</h2>
            <span className="material-symbols-outlined text-light-secondary text-[20px]" aria-hidden="true">
              location_on
            </span>
          </header>
          <div className="flex flex-col gap-gutter-xs">
            {districtStats.map((item) => (
              <div key={item.label} className="grid grid-cols-[120px_1fr_40px] items-center gap-gutter-sm">
                <span className="font-body text-body-md text-light-on-surface truncate">{item.label}</span>
                <div className="h-2 rounded-xs bg-light-surface-container-high overflow-hidden">
                  <div className="h-full bg-light-primary rounded-xs" style={{ width: `${item.widthPct}%` }} />
                </div>
                <span className="font-mono text-mono-md text-light-on-surface text-right tabular-nums">
                  {item.count}
                </span>
              </div>
            ))}
          </div>
        </article>

        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm h-full">
          <header className="flex items-center justify-between gap-gutter-sm">
            <h2 className="font-title text-title-md text-light-on-surface">Admission category</h2>
            <span className="material-symbols-outlined text-light-tertiary text-[20px]" aria-hidden="true">
              how_to_reg
            </span>
          </header>
          <div className="flex flex-col gap-gutter-xs">
            {admissionStats.map((item) => (
              <div key={item.label} className="grid grid-cols-[130px_1fr_40px] items-center gap-gutter-sm">
                <span className="font-body text-body-md text-light-on-surface truncate">{item.label}</span>
                <div className="h-2 rounded-xs bg-light-surface-container-high overflow-hidden">
                  <div className="h-full bg-light-primary rounded-xs" style={{ width: `${item.widthPct}%` }} />
                </div>
                <span className="font-mono text-mono-md text-light-on-surface text-right tabular-nums">
                  {item.count}
                </span>
              </div>
            ))}
          </div>
        </article>
      </section>

      {/* Row 4: Batch, Scholarship, Blood Group */}
      <section
        aria-label="Batch, scholarship, and blood group breakdowns"
        className="grid grid-cols-1 md:grid-cols-3 gap-gutter-md items-stretch"
      >
        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm h-full">
          <header className="flex items-center justify-between gap-gutter-sm">
            <h2 className="font-title text-title-md text-light-on-surface">Batch</h2>
            <span className="material-symbols-outlined text-light-primary text-[20px]" aria-hidden="true">
              calendar_month
            </span>
          </header>
          <div className="flex flex-col gap-gutter-xs">
            {batchStats.map((item) => (
              <div key={item.label} className="grid grid-cols-[100px_1fr_40px] items-center gap-gutter-sm">
                <span className="font-mono text-mono-md text-light-on-surface">{item.label}</span>
                <div className="h-2 rounded-xs bg-light-surface-container-high overflow-hidden">
                  <div className="h-full bg-light-primary rounded-xs" style={{ width: `${item.widthPct}%` }} />
                </div>
                <span className="font-mono text-mono-md text-light-on-surface text-right tabular-nums">
                  {item.count}
                </span>
              </div>
            ))}
          </div>
        </article>

        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm h-full">
          <header className="flex items-center justify-between gap-gutter-sm">
            <h2 className="font-title text-title-md text-light-on-surface">Scholarship</h2>
            <span className="material-symbols-outlined text-success text-[20px]" aria-hidden="true">
              school
            </span>
          </header>
          <div className="flex flex-col gap-gutter-xs">
            {scholarshipStats.map((item, idx) => (
              <div key={item.label} className="grid grid-cols-[140px_1fr_40px] items-center gap-gutter-sm">
                <span className="font-body text-body-md text-light-on-surface truncate">{item.label}</span>
                <div className="h-2 rounded-xs bg-light-surface-container-high overflow-hidden">
                  <div
                    className={`h-full ${idx === 0 ? 'bg-success' : 'bg-light-primary'} rounded-xs`}
                    style={{ width: `${item.widthPct}%` }}
                  />
                </div>
                <span className="font-mono text-mono-md text-light-on-surface text-right tabular-nums">
                  {item.count}
                </span>
              </div>
            ))}
          </div>
        </article>

        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm h-full">
          <header className="flex items-center justify-between gap-gutter-sm">
            <h2 className="font-title text-title-md text-light-on-surface">Blood group</h2>
            <span className="material-symbols-outlined text-light-error text-[20px]" aria-hidden="true">
              bloodtype
            </span>
          </header>
          <div className="grid grid-cols-2 gap-gutter-sm">
            {bloodStats.map((b) => (
              <div
                key={b.label}
                className="bg-light-surface-container-low rounded-sm px-3 py-2 flex items-center justify-between"
              >
                <span className="font-label text-label-md text-light-on-surface">{b.label}</span>
                <span className="font-mono text-mono-md text-light-primary tabular-nums">
                  {b.count}
                </span>
              </div>
            ))}
          </div>
        </article>
      </section>
        </>
      )}
    </div>
  );
};
