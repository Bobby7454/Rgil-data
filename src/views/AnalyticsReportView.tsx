import React, { useMemo, useState } from 'react';
import { ChevronRight, Download, RefreshCw } from 'lucide-react';
import { useRecords } from '../context/RecordsContext';
import { generateBatchOptions } from '../data/aknuCatalog';
import { exportFullWorkbook } from '../utils/spreadsheet';

export const AnalyticsReportView: React.FC = () => {
  const {
    activeStudents,
    results,
    decemberBirthdays,
    metrics,
    navigate,
    runAknuSync,
    hasPermission,
  } = useRecords();
  const canExport = hasPermission('canExport');
  const canAknuSync = hasPermission('canAknuSync');
  const [refreshing, setRefreshing] = useState(false);

  const clearance = useMemo(() => {
    const passed = results.filter((r) => r.status === 'Pass');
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
  }, [results]);

  const semesterPassTrend = useMemo(() => {
    const bySem = new Map<number, { total: number; passed: number }>();
    for (const r of results) {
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
  }, [results]);

  const hardestPapers = useMemo(() => {
    const bySubject = new Map<string, { total: number; failed: number }>();
    for (const r of results) {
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
  }, [results]);

  const countGroup = (
    extractor: (s: (typeof activeStudents)[number]) => string,
    preferredOrder: string[],
  ) => {
    const map = new Map<string, number>();
    for (const s of activeStudents) {
      const k = extractor(s);
      if (k) map.set(k, (map.get(k) || 0) + 1);
    }
    const keys = Array.from(new Set([...preferredOrder, ...Array.from(map.keys())])).filter((k) =>
      activeStudents.length === 0 ? preferredOrder.includes(k) : (map.get(k) || 0) > 0,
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
    [activeStudents],
  );

  const districtStats = useMemo(
    () =>
      countGroup(
        (s) => s.district,
        ['Kakinada', 'East Godavari', 'Konaseema', 'West Godavari', 'Visakhapatnam', 'Anakapalli'],
      ),
    [activeStudents],
  );

  const admissionStats = useMemo(
    () =>
      countGroup(
        (s) => s.admissionCategory,
        ['LAWCET Convener', 'Management Quota', 'Spot Admission', 'EWS Quota'],
      ),
    [activeStudents],
  );

  const batchStats = useMemo(() => {
    const observed = Array.from(new Set(activeStudents.map((s) => s.batch).filter(Boolean))).sort((a, b) =>
      b.localeCompare(a),
    );
    const preferred = observed.length > 0 ? observed : generateBatchOptions([]).slice(0, 5);
    return countGroup((s) => s.batch, preferred);
  }, [activeStudents]);

  const scholarshipStats = useMemo(
    () =>
      countGroup(
        (s) => s.scholarship,
        ['Post-Matric (JVD)', 'Self-Financed', 'Merit / Bar Council'],
      ),
    [activeStudents],
  );

  const bloodStats = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of activeStudents) {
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
  }, [activeStudents]);

  const statusBreakdown = useMemo(() => {
    const total = activeStudents.length || 1;
    const provisional = activeStudents.filter((s) => s.status === 'Provisional').length;
    const arrears = activeStudents.filter((s) => s.status === 'Arrears').length;
    const finalCount = activeStudents.filter((s) => s.status === 'Final').length;
    const discontinued = activeStudents.filter((s) => s.status === 'Discontinued').length;
    const readmitted = activeStudents.filter(
      (s) => Boolean(s.readmissionOrderNo) && s.status !== 'Discontinued',
    ).length;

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
      {
        status: 'Discontinued' as const,
        label: 'Discontinued',
        count: discontinued,
        bar: 'bg-light-error',
        text: 'text-light-error',
      },
    ];

    return {
      items: items.map((item) => ({
        ...item,
        pct: activeStudents.length > 0 ? Number(((item.count / total) * 100).toFixed(1)) : 0,
      })),
      discontinuedPct:
        activeStudents.length > 0 ? `${((discontinued / total) * 100).toFixed(1)}%` : '0.0%',
      readmitted,
    };
  }, [activeStudents]);

  const discontinuedByCohort = useMemo(() => {
    const map = new Map<string, { course: string; batch: string; count: number }>();
    for (const s of activeStudents) {
      if (s.status !== 'Discontinued') continue;
      const key = `${s.course}::${s.batch}`;
      const prev = map.get(key) || { course: s.course, batch: s.batch, count: 0 };
      prev.count++;
      map.set(key, prev);
    }
    const list = Array.from(map.values()).sort(
      (a, b) => b.count - a.count || b.batch.localeCompare(a.batch) || a.course.localeCompare(b.course),
    );
    const maxCount = Math.max(...list.map((i) => i.count), 1);
    return list.map((item) => ({
      ...item,
      widthPct: Math.max(8, Math.round((item.count / maxCount) * 100)),
    }));
  }, [activeStudents]);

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
            Comprehensive academic, examination, and demographic breakdown across {metrics.totalEnrolled} enrolled RGIL students.
          </p>
        </div>

        {(canExport || canAknuSync) && (
          <div className="flex flex-wrap items-center gap-gutter-sm">
            {canExport && (
              <button
                type="button"
                onClick={() => exportFullWorkbook(activeStudents, results)}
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

      {/* Top 5-Metric Strip */}
      <section
        aria-label="Analytics highlights"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-gutter-md items-stretch"
      >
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
              {metrics.paperPassRate}
            </span>
            <span className="font-label text-label-md text-light-on-surface-variant">
              {metrics.passedPapers.toLocaleString()} passed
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
              {metrics.avgCgpa}
            </span>
            <span className="font-label text-label-md text-light-on-surface-variant">
              {metrics.rankedStudentsCount} ranked
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => navigate('students', { preset: { status: 'Discontinued' } })}
          className="text-left bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm hover:border-light-error hover:bg-light-surface-container-low transition-colors duration-state-change cursor-pointer"
        >
          <header className="flex items-center justify-between gap-gutter-sm w-full">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              Discontinued students
            </span>
            <span className="material-symbols-outlined text-light-error text-[20px]" aria-hidden="true">
              person_off
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-gutter-sm w-full">
            <span
              className={`font-headline text-headline-lg tabular-nums ${
                metrics.discontinuedCount > 0 ? 'text-light-error' : 'text-light-on-surface'
              }`}
            >
              {metrics.discontinuedCount}
            </span>
            <span className="font-label text-label-md text-light-error">
              {statusBreakdown.discontinuedPct} of enrolled
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => navigate('students', { preset: { birthMonth: 12 } })}
          className="text-left bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm hover:border-light-primary hover:bg-light-surface-container-low transition-colors duration-state-change cursor-pointer"
        >
          <header className="flex items-center justify-between gap-gutter-sm w-full">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              Birthdays in December
            </span>
            <span className="material-symbols-outlined text-light-tertiary text-[20px]" aria-hidden="true">
              cake
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-gutter-sm w-full">
            <span className="font-headline text-headline-lg text-light-on-surface tabular-nums">
              {decemberBirthdays.length}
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
              {metrics.dataHealthPct}
            </span>
            <span className="font-label text-label-md text-light-error">
              {metrics.correctionsCount} to fix
            </span>
          </div>
        </button>
      </section>

      {/* Row 0: Academic Status & Discontinued Breakdown */}
      <section
        aria-label="Academic status and discontinuation breakdown"
        className="grid grid-cols-1 lg:grid-cols-2 gap-gutter-md items-stretch"
      >
        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md h-full">
          <header className="flex items-center justify-between gap-gutter-sm">
            <div>
              <h2 className="font-title text-title-md text-light-on-surface">
                Academic status overview
              </h2>
              <p className="font-body text-body-md text-light-on-surface-variant">
                Distribution across {metrics.totalEnrolled} students · {statusBreakdown.readmitted} readmitted via official order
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
                  Discontinued students by batch
                </h2>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  {metrics.discontinuedCount} currently flagged as Discontinued across courses
                </p>
              </div>
              <span className="material-symbols-outlined text-light-error text-[20px]" aria-hidden="true">
                person_off
              </span>
            </header>

            {discontinuedByCohort.length === 0 ? (
              <p className="py-6 text-center font-body text-body-md text-light-on-surface-variant">
                No students are currently flagged as Discontinued.
              </p>
            ) : (
              <div className="flex flex-col gap-gutter-xs">
                {discontinuedByCohort.map((item) => (
                  <button
                    key={`${item.course}-${item.batch}`}
                    type="button"
                    onClick={() =>
                      navigate('students', {
                        preset: { course: item.course, batch: item.batch, status: 'Discontinued' },
                      })
                    }
                    className="grid grid-cols-[190px_1fr_44px] items-center gap-gutter-sm text-left py-1 px-1.5 -mx-1.5 rounded-xs hover:bg-light-surface-container-low transition-colors duration-state-change cursor-pointer"
                  >
                    <span className="font-body text-body-md text-light-on-surface truncate">
                      {item.course.replace(' (3-Year)', '').replace(' (5-Year)', '')} ·{' '}
                      <span className="font-mono text-mono-sm">{item.batch}</span>
                    </span>
                    <div className="h-2.5 rounded-xs bg-light-surface-container-high overflow-hidden">
                      <div
                        className="h-full bg-light-error rounded-xs"
                        style={{ width: `${item.widthPct}%` }}
                      />
                    </div>
                    <span className="font-mono text-mono-md text-light-error text-right tabular-nums">
                      {item.count}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <footer className="pt-gutter-sm border-t border-light-outline-variant flex items-center justify-between gap-gutter-sm">
            <span className="font-body text-body-md text-light-on-surface-variant">
              Reinstatement requires a verified AKNU Readmission Order
            </span>
            <button
              type="button"
              onClick={() => navigate('students', { preset: { status: 'Discontinued' } })}
              className="font-label text-label-md text-light-primary hover:underline shrink-0 cursor-pointer"
            >
              View all {metrics.discontinuedCount}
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
              No semester results available yet. Upload or fetch AKNU results to plot pass rates.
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

      {/* Row 2: Hardest Papers & December Birthdays */}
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
                No failed or absent paper attempts recorded yet.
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
                  Birthdays in December
                </h2>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  {decemberBirthdays.length} students celebrating this month
                </p>
              </div>
              <span className="material-symbols-outlined text-light-tertiary text-[20px]" aria-hidden="true">
                cake
              </span>
            </header>

            <div className="divide-y divide-light-outline-variant">
              {decemberBirthdays.slice(0, 3).map((st) => (
                <button
                  key={st.id}
                  type="button"
                  onClick={() => navigate('student-details', { studentId: st.id })}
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
          </div>

          <footer className="pt-gutter-sm border-t border-light-outline-variant flex items-center justify-between gap-gutter-sm">
            <span className="font-body text-body-md text-light-on-surface-variant">
              Showing next 3 of {decemberBirthdays.length} in December
            </span>
            <button
              type="button"
              onClick={() => navigate('students', { preset: { birthMonth: 12 } })}
              className="font-label text-label-md text-light-primary hover:underline shrink-0 cursor-pointer"
            >
              View all {decemberBirthdays.length}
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
    </div>
  );
};
