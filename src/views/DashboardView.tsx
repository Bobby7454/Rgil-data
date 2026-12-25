import React, { useEffect, useMemo, useState } from 'react';
import { BarChart3, RefreshCw, Upload, UserPlus } from 'lucide-react';
import { AddStudentModal } from '../components/AddStudentModal';
import { DashboardLoadingSkeleton } from '../components/RecordsLoadingState';
import { useRecords } from '../context/RecordsContext';
import type { DailySummaryReport } from '../types/academic';
import {
  analyzeExamTurnaround,
  detectStudentAnomalies,
  evaluateScholarshipEligibility,
  generateAdminActionQueue,
  loadScholarshipRules,
} from '../utils/offlineIntelligence';

const ROMAN_SEM = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

function formatShortDate(iso: string): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '—';
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export const DashboardView: React.FC = () => {
  const {
    students,
    activeStudents,
    results,
    examSchedules,
    cohortSummaries,
    metrics,
    isLoadingRecords,
    navigate,
    hasPermission,
    fetchDailySummary,
  } = useRecords();
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [dailySummary, setDailySummary] = useState<DailySummaryReport | null>(null);
  const canAdd = hasPermission('canAdd');
  const canBulkUpload = hasPermission('canBulkUpload');

  useEffect(() => {
    let cancelled = false;
    fetchDailySummary(false)
      .then((sum) => {
        if (!cancelled) setDailySummary(sum);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [fetchDailySummary]);

  const cgpaBands = useMemo(() => {
    const discontinued = activeStudents.filter((s) => s.status === 'Discontinued').length;
    const clean = activeStudents.filter(
      (s) => s.arrearsCount === 0 && s.status !== 'Arrears' && s.status !== 'Discontinued',
    );
    const arrears = activeStudents.filter(
      (s) => s.status !== 'Discontinued' && (s.arrearsCount > 0 || s.status === 'Arrears'),
    ).length;

    const dist = clean.filter((s) => s.semestersEntered > 0 && s.cgpa >= 7.0).length;
    const firstClass = clean.filter(
      (s) => s.semestersEntered > 0 && s.cgpa >= 6.0 && s.cgpa < 7.0,
    ).length;
    const secondClass = clean.filter(
      (s) => s.semestersEntered > 0 && s.cgpa >= 5.0 && s.cgpa < 6.0,
    ).length;
    const passClass = clean.filter(
      (s) => s.semestersEntered > 0 && s.cgpa >= 4.0 && s.cgpa < 5.0,
    ).length;
    const failCgpa = clean.filter(
      (s) => s.semestersEntered > 0 && s.cgpa > 0 && s.cgpa < 4.0,
    ).length;

    const maxVal = Math.max(
      dist,
      firstClass,
      secondClass,
      passClass,
      failCgpa,
      arrears,
      discontinued,
      1,
    );

    const barPct = (val: number) => (val > 0 ? Math.max(8, Math.round((val / maxVal) * 100)) : 0);

    const bands = [
      { label: '7.00+ (Distinction)', count: dist, barClass: 'bg-light-primary', textClass: 'text-light-on-surface', pct: barPct(dist) },
      { label: '6.00 – 6.99 (First Class)', count: firstClass, barClass: 'bg-light-primary', textClass: 'text-light-on-surface', pct: barPct(firstClass) },
      { label: '5.00 – 5.99 (Second Class)', count: secondClass, barClass: 'bg-light-secondary', textClass: 'text-light-on-surface', pct: barPct(secondClass) },
      { label: '4.00 – 4.99 (Pass)', count: passClass, barClass: 'bg-light-secondary', textClass: 'text-light-on-surface', pct: barPct(passClass) },
      { label: 'Below 4.00 (Fail)', count: failCgpa, barClass: 'bg-light-error', textClass: 'text-light-error', pct: barPct(failCgpa) },
      { label: 'With Arrears', count: arrears, barClass: 'bg-light-error', textClass: 'text-light-error', pct: barPct(arrears) },
    ];
    if (discontinued > 0) {
      bands.push({
        label: 'Discontinued',
        count: discontinued,
        barClass: 'bg-light-error',
        textClass: 'text-light-error',
        pct: barPct(discontinued),
      });
    }
    return bands;
  }, [activeStudents]);

  const examForecast = useMemo(
    () => analyzeExamTurnaround(examSchedules),
    [examSchedules],
  );

  const topActionAlerts = useMemo(() => {
    const rules = loadScholarshipRules();
    const scholarshipReport = evaluateScholarshipEligibility(activeStudents, rules);
    const qualityReport = detectStudentAnomalies(students);
    return generateAdminActionQueue({
      students: activeStudents,
      results,
      examSchedules,
      scholarshipReport,
      qualityReport,
      examForecast,
    }).slice(0, 4);
  }, [students, activeStudents, results, examSchedules, examForecast]);

  const topScholars = useMemo(() => {
    return [...activeStudents]
      .filter(
        (s) =>
          s.cgpa > 0 &&
          s.arrearsCount === 0 &&
          s.status !== 'Arrears' &&
          s.status !== 'Discontinued',
      )
      .sort(
        (a, b) =>
          b.cgpa - a.cgpa ||
          (b.percentage || 0) - (a.percentage || 0) ||
          (b.semestersEntered || 0) - (a.semestersEntered || 0) ||
          a.regNo.localeCompare(b.regNo, undefined, { numeric: true }),
      )
      .slice(0, 3);
  }, [activeStudents]);

  const arrearsPct =
    metrics.totalEnrolled > 0
      ? ((metrics.pendingArrears / metrics.totalEnrolled) * 100).toFixed(1)
      : '0.0';

  return (
    <div className="flex flex-col gap-gutter-md">
      {/* Page Header & Quick Actions */}
      <header className="flex flex-col md:flex-row md:items-center md:justify-between gap-gutter-md pb-gutter-sm border-b border-light-outline-variant">
        <div>
          <h1 className="font-headline text-headline-lg text-light-on-surface text-balance">
            Academic Records Overview
          </h1>
          <p className="font-body text-body-md text-light-on-surface-variant text-pretty">
            Rajiv Gandhi Institute of Law, Kakinada · Active Session 2024–25
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => navigate('analytics')}
            className="inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary transition-colors duration-state-change ease-state-change cursor-pointer whitespace-nowrap shrink-0"
          >
            <BarChart3 className="w-4 h-4 shrink-0" aria-hidden={true} />
            <span className="font-label text-label-lg leading-none whitespace-nowrap">Analytics Report</span>
          </button>

          {canBulkUpload && (
            <button
              type="button"
              onClick={() => navigate('upload')}
              className="inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary transition-colors duration-state-change ease-state-change cursor-pointer whitespace-nowrap shrink-0"
            >
              <Upload className="w-4 h-4 shrink-0" aria-hidden={true} />
              <span className="font-label text-label-lg leading-none whitespace-nowrap">Upload Data</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => navigate('aknu')}
            className="inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary transition-colors duration-state-change ease-state-change cursor-pointer whitespace-nowrap shrink-0"
          >
            <RefreshCw className="w-4 h-4 shrink-0" aria-hidden={true} />
            <span className="font-label text-label-lg leading-none whitespace-nowrap">Fetch from AKNU</span>
          </button>

          {canAdd && (
            <button
              type="button"
              onClick={() => setAddModalOpen(true)}
              className="inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary transition-colors duration-state-change ease-state-change cursor-pointer whitespace-nowrap shrink-0"
            >
              <UserPlus className="w-4 h-4 shrink-0" aria-hidden={true} />
              <span className="font-label text-label-lg leading-none whitespace-nowrap">Add Student</span>
            </button>
          )}
        </div>
      </header>

      {isLoadingRecords && students.length === 0 ? (
        <>
          <DashboardLoadingSkeleton />
          <AddStudentModal open={addModalOpen} onClose={() => setAddModalOpen(false)} />
        </>
      ) : (
        <>
      {/* 4-Metric KPI Strip */}
      <section
        aria-label="Key academic metrics"
        className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-gutter-md items-stretch"
      >
        <button
          type="button"
          onClick={() => navigate('students')}
          className="text-left bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm hover:border-light-primary hover:bg-light-surface-container-low focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary transition-colors duration-state-change cursor-pointer"
        >
          <header className="flex items-center justify-between gap-gutter-sm w-full">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              Total enrolled
            </span>
            <span className="material-symbols-outlined text-light-primary text-[20px]" aria-hidden="true">
              groups
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-gutter-sm w-full">
            <span className="font-headline text-headline-lg text-light-on-surface tabular-nums">
              {metrics.totalEnrolled}
            </span>
            <span className="font-label text-label-md text-light-on-surface-variant">
              {metrics.totalEnrolled > 0
                ? `${cohortSummaries.length} cohort${cohortSummaries.length === 1 ? '' : 's'}`
                : 'Ready for upload'}
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => navigate('results')}
          className="text-left bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm hover:border-light-primary hover:bg-light-surface-container-low focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary transition-colors duration-state-change cursor-pointer"
        >
          <header className="flex items-center justify-between gap-gutter-sm w-full">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              Overall pass rate
            </span>
            <span className="material-symbols-outlined text-light-secondary text-[20px]" aria-hidden="true">
              verified
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-gutter-sm w-full">
            <span className="font-headline text-headline-lg text-light-on-surface tabular-nums">
              {metrics.overallPassRate}
            </span>
            <span className="font-label text-label-md text-light-on-surface-variant">
              {metrics.clearedAll} cleared all
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => navigate('students', { preset: { status: 'Arrears' } })}
          className="text-left bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm hover:border-light-primary hover:bg-light-surface-container-low focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary transition-colors duration-state-change cursor-pointer"
        >
          <header className="flex items-center justify-between gap-gutter-sm w-full">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              Pending arrears
            </span>
            <span className="material-symbols-outlined text-warning text-[20px]" aria-hidden="true">
              assignment_late
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-gutter-sm w-full">
            <span className="font-headline text-headline-lg text-light-on-surface tabular-nums">
              {metrics.pendingArrears}
            </span>
            <span className="font-label text-label-md text-warning">
              {arrearsPct}% of active
              {metrics.discontinuedCount > 0 ? ` · ${metrics.discontinuedCount} disc.` : ''}
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => navigate('corrections')}
          className="text-left bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm hover:border-light-primary hover:bg-light-surface-container-low focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary transition-colors duration-state-change cursor-pointer"
        >
          <header className="flex items-center justify-between gap-gutter-sm w-full">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              Data corrections
            </span>
            <span className="material-symbols-outlined text-light-error text-[20px]" aria-hidden="true">
              error_outline
            </span>
          </header>
          <div className="flex items-baseline justify-between gap-gutter-sm w-full">
            <span className="font-headline text-headline-lg text-light-on-surface tabular-nums">
              {metrics.correctionsCount}
            </span>
            <span className="font-label text-label-md text-light-error">
              {metrics.correctionsCount > 0 ? 'Needs review' : 'All verified'}
            </span>
          </div>
        </button>
      </section>

      {/* Compact Daily Office Briefing Strip */}
      {dailySummary && (
        <section
          aria-label="Daily office briefing"
          className="bg-light-surface-container-lowest border border-light-outline-variant rounded px-gutter-md py-3 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
        >
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs">
            <div>
              <span className="font-label uppercase text-light-on-surface-variant">Today Counter: </span>
              <span className="font-mono font-bold text-light-on-surface tabular-nums">
                ₹{dailySummary.feeCounter.todayTotal.toLocaleString('en-IN')}
              </span>{' '}
              <span className="text-light-on-surface-variant">
                ({dailySummary.feeCounter.todayCount} items)
              </span>
            </div>
            <div>
              <span className="font-label uppercase text-light-on-surface-variant">Unmatched Fees: </span>
              <span
                className={`font-mono font-bold tabular-nums ${
                  dailySummary.feeCounter.unmatchedCount > 0 ? 'text-light-error' : 'text-success'
                }`}
              >
                {dailySummary.feeCounter.unmatchedCount}
              </span>
            </div>
            <div>
              <span className="font-label uppercase text-light-on-surface-variant">Reval Windows: </span>
              <span className="font-mono font-bold text-light-primary tabular-nums">
                {dailySummary.examsAndRevaluation.activeRevaluationWindows.length} open
              </span>
            </div>
            <div>
              <span className="font-label uppercase text-light-on-surface-variant">Auto Actions: </span>
              <span className="font-mono font-semibold text-light-on-surface tabular-nums">
                {dailySummary.recentRuns.filter((r) => r.status === 'applied').length} logged
              </span>
            </div>
            {(!dailySummary.systemHealth.sessionSecretConfigured ||
              !dailySummary.systemHealth.examFeeApiKeyConfigured) && (
              <span className="text-amber-800 font-semibold">
                .env check needed
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => navigate('automation')}
              className="px-3 py-1.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant text-light-primary hover:border-light-primary font-label text-label-md cursor-pointer"
            >
              Daily Brief &amp; Undo Log
            </button>
          </div>
        </section>
      )}

      {/* Centerpiece: Programme-by-Batch Summary Table */}
      <section aria-label="Programme and batch summary" className="flex flex-col gap-gutter-sm">
        <div className="flex items-center justify-between gap-gutter-md">
          <div>
            <h2 className="font-headline text-headline-md text-light-on-surface">
              Programme &amp; Batch Summary
            </h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              Enrollment, pass rate, and cumulative grade point average across active AKNU law cohorts.
            </p>
          </div>
          <button
            type="button"
            onClick={() => navigate('students')}
            className="font-label text-label-lg text-light-primary hover:underline shrink-0 cursor-pointer"
          >
            View all students
          </button>
        </div>

        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                  <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase">
                    <span className="font-label text-label-md">Programme &amp; Batch</span>
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase text-right">
                    <span className="font-label text-label-md">Enrolled</span>
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase text-right">
                    <span className="font-label text-label-md">Passed All</span>
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase text-right">
                    <span className="font-label text-label-md">With Arrears</span>
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase text-right">
                    <span className="font-label text-label-md">Pass Rate</span>
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase text-right">
                    <span className="font-label text-label-md">Avg CGPA</span>
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase">
                    <span className="font-label text-label-md">Status</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-light-outline-variant">
                {cohortSummaries.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-10 text-center">
                      <div className="flex flex-col items-center gap-gutter-sm max-w-md mx-auto">
                        <p className="font-title text-title-md text-light-on-surface">
                          No student records uploaded yet
                        </p>
                        <p className="font-body text-body-md text-light-on-surface-variant">
                          Upload your institutional Excel/CSV sheet, fetch student records directly from AKNU, or add a student manually to begin.
                        </p>
                        <div className="flex flex-wrap items-center justify-center gap-gutter-sm pt-1">
                          {canBulkUpload && (
                            <button
                              type="button"
                              onClick={() => navigate('upload')}
                              className="inline-flex items-center gap-gutter-xs px-3.5 py-1.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer"
                            >
                              Upload Excel / CSV
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => navigate('aknu')}
                            className="inline-flex items-center gap-gutter-xs px-3.5 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-primary hover:bg-light-surface-container-low font-label text-label-md cursor-pointer"
                          >
                            Fetch from AKNU
                          </button>
                        </div>
                      </div>
                    </td>
                  </tr>
                ) : (
                  cohortSummaries.map((c) => (
                  <tr
                    key={`${c.course}-${c.batch}`}
                    onClick={() =>
                      navigate('students', {
                        preset: { course: c.course, batch: c.batch },
                      })
                    }
                    className="hover:bg-light-surface-container-low transition-colors duration-state-change cursor-pointer"
                  >
                    <td className="px-4 py-3 text-light-on-surface">
                      <span className="font-body text-body-md font-semibold">
                        {c.course} · {c.batch}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-light-on-surface text-right tabular-nums">
                      <span className="font-mono text-mono-md">{c.enrolled}</span>
                    </td>
                    <td className="px-4 py-3 text-light-on-surface text-right tabular-nums">
                      <span className="font-mono text-mono-md">{c.passedAll}</span>
                    </td>
                    <td className="px-4 py-3 text-light-on-surface text-right tabular-nums">
                      <span className="font-mono text-mono-md">{c.withArrears}</span>
                    </td>
                    <td
                      className={`px-4 py-3 text-right tabular-nums ${
                        c.passRate >= 85 ? 'text-success' : 'text-light-on-surface'
                      }`}
                    >
                      <span className="font-mono text-mono-md">{c.passRate.toFixed(1)}%</span>
                    </td>
                    <td className="px-4 py-3 text-light-on-surface text-right tabular-nums">
                      <span className="font-mono text-mono-md">{c.avgCgpa.toFixed(2)}</span>
                    </td>
                    <td className="px-4 py-3">
                      {c.status === 'Final' ? (
                        <span
                          role="status"
                          className="inline-flex items-center px-2.5 py-0.5 rounded-xs bg-success-container text-on-success-container"
                        >
                          <span className="font-label text-label-md">Final</span>
                        </span>
                      ) : (
                        <span
                          role="status"
                          className="inline-flex items-center px-2.5 py-0.5 rounded-xs bg-warning-container text-on-warning-container"
                        >
                          <span className="font-label text-label-md">Provisional</span>
                        </span>
                      )}
                    </td>
                  </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Bottom Row: Side-by-Side Distribution & Top Scholars */}
      <section
        aria-label="Academic distributions and top scholars"
        className="grid grid-cols-1 lg:grid-cols-2 gap-gutter-md items-stretch"
      >
        {/* CGPA Distribution Card */}
        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col justify-between gap-gutter-md h-full">
          <div className="flex flex-col gap-gutter-md">
            <header className="flex items-center justify-between gap-gutter-sm">
              <div>
                <h3 className="font-title text-title-md text-light-on-surface">
                  CGPA &amp; Class Distribution
                </h3>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  All {metrics.totalEnrolled} active students across semesters
                </p>
              </div>
              <span className="material-symbols-outlined text-light-primary text-[20px]" aria-hidden="true">
                bar_chart
              </span>
            </header>

            <div className="flex flex-col gap-gutter-sm">
              {cgpaBands.map((band) => (
                <div
                  key={band.label}
                  className="grid grid-cols-[175px_1fr_48px] items-center gap-gutter-sm"
                >
                  <span className={`font-body text-body-md ${band.textClass}`}>
                    {band.label}
                  </span>
                  <div className="h-2.5 rounded-xs bg-light-surface-container-high overflow-hidden">
                    <div
                      className={`h-full ${band.barClass} rounded-xs`}
                      style={{ width: `${Math.min(100, band.pct)}%` }}
                    />
                  </div>
                  <span className={`font-mono text-mono-md ${band.textClass} text-right tabular-nums`}>
                    {band.count}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <footer className="pt-gutter-sm border-t border-light-outline-variant flex items-center justify-between gap-gutter-sm">
            <span className="font-body text-body-md text-light-on-surface-variant">
              Demographics, clearance modes &amp; paper difficulty
            </span>
            <button
              type="button"
              onClick={() => navigate('analytics')}
              className="font-label text-label-md text-light-primary hover:underline shrink-0 cursor-pointer"
            >
              Open analytics report
            </button>
          </footer>
        </article>

        {/* Top Academic Performers Card (All-Clear Only) */}
        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col justify-between gap-gutter-md h-full">
          <div className="flex flex-col gap-gutter-sm">
            <header className="flex items-center justify-between gap-gutter-sm">
              <div>
                <h3 className="font-title text-title-md text-light-on-surface">
                  Top Academic Performers
                </h3>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  All-clear students with highest cumulative GPA
                </p>
              </div>
              <span className="material-symbols-outlined text-light-tertiary text-[20px]" aria-hidden="true">
                workspace_premium
              </span>
            </header>

            <div className="divide-y divide-light-outline-variant">
              {topScholars.length === 0 ? (
                <p className="py-6 text-center font-body text-body-md text-light-on-surface-variant">
                  No all-clear graded CGPA records yet. Only students with zero arrears qualify for Top Academic Performers.
                </p>
              ) : (
                topScholars.map((st, idx) => (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => navigate('student-details', { studentId: st.id })}
                    className="w-full py-2 flex items-center justify-between gap-gutter-sm hover:bg-light-surface-container-low px-1.5 rounded-xs transition-colors duration-state-change text-left cursor-pointer"
                  >
                    <div className="flex items-center gap-gutter-sm min-w-0">
                      <span
                        className={`w-6 h-6 rounded-full flex items-center justify-center font-label text-label-md shrink-0 ${
                          idx === 0
                            ? 'bg-light-tertiary-container text-light-on-tertiary-container'
                            : 'bg-light-surface-container-high text-light-on-surface'
                        }`}
                      >
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="font-body text-body-md font-semibold text-light-on-surface truncate">
                          {st.fullName}
                        </div>
                        <div className="font-mono text-mono-md text-light-on-surface-variant">
                          {st.regNo} · {st.course.replace(' (5-Year)', '').replace(' (3-Year)', ' (3-Yr)')} · 0 arrears
                        </div>
                      </div>
                    </div>
                    <span className="font-mono text-mono-md text-light-primary tabular-nums shrink-0">
                      {st.cgpa.toFixed(2)} CGPA
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>

          <footer className="pt-gutter-sm border-t border-light-outline-variant flex items-center justify-between gap-gutter-sm">
            <span className="font-body text-body-md text-light-on-surface-variant tabular-nums">
              {metrics.clearedAll} all-clear student{metrics.clearedAll === 1 ? '' : 's'} across cohorts
            </span>
            <button
              type="button"
              onClick={() => navigate('students')}
              className="font-label text-label-md text-light-primary hover:underline shrink-0 cursor-pointer"
            >
              View student directory
            </button>
          </footer>
        </article>
      </section>

      {/* Examination-to-Result Timeline & Offline Automation Alerts */}
      <section
        aria-label="Examination turnaround and offline automation alerts"
        className="grid grid-cols-1 lg:grid-cols-2 gap-gutter-md items-stretch"
      >
        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col justify-between gap-gutter-md h-full">
          <div className="flex flex-col gap-gutter-sm">
            <header className="flex items-center justify-between gap-gutter-sm">
              <div>
                <h3 className="font-title text-title-md text-light-on-surface">
                  Examination-to-Result Timeline
                </h3>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  {examForecast.overallAvgDays !== null
                    ? `Average ${examForecast.overallAvgDays} days from last exam to result release`
                    : 'Track days elapsed between last examination and result declaration'}
                </p>
              </div>
              <span className="material-symbols-outlined text-light-primary text-[20px]" aria-hidden="true">
                event_note
              </span>
            </header>

            {examSchedules.length === 0 ? (
              <div className="py-6 text-center">
                <p className="font-body text-body-md text-light-on-surface-variant">
                  No examination timetables recorded yet. Upload a timetable PDF or sheet to track exam-to-result durations.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-light-outline-variant">
                {examSchedules.slice(0, 4).map((ex) => {
                  const pendingInfo = examForecast.pendingPredictions.find(
                    (p) => p.exam.id === ex.id,
                  );
                  return (
                    <div
                      key={ex.id}
                      className="py-2 flex items-center justify-between gap-gutter-sm"
                    >
                      <div className="min-w-0">
                        <div className="font-body text-body-md font-semibold text-light-on-surface truncate">
                          {ex.course} · Batch {ex.batch} · Sem {ROMAN_SEM[ex.semester] || ex.semester}
                        </div>
                        <div className="font-body text-body-sm text-light-on-surface-variant tabular-nums">
                          Last exam: {formatShortDate(ex.lastExamDate)}
                          {ex.resultDeclarationDate
                            ? ` → Result: ${formatShortDate(ex.resultDeclarationDate)}`
                            : ''}
                        </div>
                      </div>
                      <div className="text-right shrink-0 tabular-nums">
                        {ex.daysToResult !== null ? (
                          <span className="font-mono text-mono-md font-semibold text-success">
                            {ex.daysToResult} {ex.daysToResult === 1 ? 'day' : 'days'}
                          </span>
                        ) : pendingInfo && pendingInfo.daysElapsed >= 0 ? (
                          <span
                            className={`font-mono text-mono-md font-semibold ${
                              pendingInfo.isOverdue ? 'text-light-error' : 'text-warning'
                            }`}
                          >
                            Waiting · {pendingInfo.daysElapsed}d
                          </span>
                        ) : (
                          <span className="font-mono text-mono-md text-light-primary">
                            Scheduled
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <footer className="pt-gutter-sm border-t border-light-outline-variant flex items-center justify-between gap-gutter-sm">
            <span className="font-body text-body-md text-light-on-surface-variant tabular-nums">
              {examSchedules.length} exam schedule{examSchedules.length === 1 ? '' : 's'} tracked
            </span>
            <button
              type="button"
              onClick={() => navigate('exams')}
              className="font-label text-label-md text-light-primary hover:underline shrink-0 cursor-pointer"
            >
              Manage examinations
            </button>
          </footer>
        </article>

        <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col justify-between gap-gutter-md h-full">
          <div className="flex flex-col gap-gutter-sm">
            <header className="flex items-center justify-between gap-gutter-sm">
              <div>
                <h3 className="font-title text-title-md text-light-on-surface">
                  Offline Automation &amp; Pending Tasks
                </h3>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  Local rule-based checks across records, scholarships, and exams
                </p>
              </div>
              <span className="material-symbols-outlined text-light-primary text-[20px]" aria-hidden="true">
                insights
              </span>
            </header>

            {topActionAlerts.length === 0 ? (
              <p className="py-6 text-center font-body text-body-md text-success">
                All local quality, scholarship, and examination checks are up to date.
              </p>
            ) : (
              <div className="divide-y divide-light-outline-variant">
                {topActionAlerts.map((al) => (
                  <button
                    key={al.id}
                    type="button"
                    onClick={() => navigate(al.targetPage)}
                    className="w-full py-2 flex items-center justify-between gap-gutter-sm text-left hover:bg-light-surface-container-low px-1.5 rounded-xs cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`h-2 w-2 rounded-full shrink-0 ${
                            al.priority === 'high'
                              ? 'bg-light-error'
                              : al.priority === 'medium'
                                ? 'bg-warning'
                                : 'bg-light-primary'
                          }`}
                        />
                        <span className="font-body text-body-md font-semibold text-light-on-surface truncate">
                          {al.title}
                        </span>
                      </div>
                      <p className="font-body text-body-sm text-light-on-surface-variant truncate pl-3.5">
                        {al.detail}
                      </p>
                    </div>
                    <span className="font-label text-label-md text-light-primary shrink-0">
                      {al.ctaLabel}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <footer className="pt-gutter-sm border-t border-light-outline-variant flex items-center justify-between gap-gutter-sm">
            <span className="font-body text-body-md text-light-on-surface-variant">
              Runs 100% offline on local database
            </span>
            <button
              type="button"
              onClick={() => navigate('automation')}
              className="font-label text-label-md text-light-primary hover:underline shrink-0 cursor-pointer"
            >
              Open automation hub
            </button>
          </footer>
        </article>
      </section>

      {/* Dedicated Data Verification & Corrections Strip */}
      <section
        aria-label="Data quality and record corrections"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded px-gutter-md py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-gutter-sm"
      >
        <div className="flex items-center gap-gutter-sm min-w-0">
          <span
            className={`material-symbols-outlined text-[20px] shrink-0 ${
              metrics.correctionsCount > 0 ? 'text-light-error' : 'text-success'
            }`}
            aria-hidden="true"
          >
            {metrics.correctionsCount > 0 ? 'fact_check' : 'verified'}
          </span>
          <div className="min-w-0">
            <h3 className="font-title text-title-sm text-light-on-surface">
              Data Verification &amp; Corrections
            </h3>
            <p className="font-body text-body-md text-light-on-surface-variant tabular-nums">
              {metrics.correctionsCount === 0
                ? '0 records currently flagged for spelling or Aadhaar mismatches.'
                : `${metrics.correctionsCount} record${metrics.correctionsCount === 1 ? '' : 's'} flagged for spelling, Aadhaar, or profile verification.`}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => navigate('corrections')}
          className="inline-flex items-center justify-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container transition-colors duration-state-change shrink-0 cursor-pointer whitespace-nowrap"
        >
          <span className="font-label text-label-md">Review corrections</span>
        </button>
      </section>

      <AddStudentModal open={addModalOpen} onClose={() => setAddModalOpen(false)} />
        </>
      )}
    </div>
  );
};
