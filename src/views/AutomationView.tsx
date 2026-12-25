import React, { useCallback, useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import { AutomationBriefingPanel } from '../components/AutomationBriefingPanel';
import { LocalLlmPanel } from '../components/LocalLlmPanel';
import { useRecords } from '../context/RecordsContext';
import { useRouteRestoration } from '../hooks/useRouteRestoration';
import { parseEnumParam } from '../utils/navigationState';
import {
  analyzeExamTurnaround,
  buildOrganizationMatrix,
  DEFAULT_SCHOLARSHIP_RULES,
  detectStudentAnomalies,
  evaluateScholarshipEligibility,
  generateAdminActionQueue,
  loadScholarshipRules,
  saveScholarshipRules,
  type ScholarshipRulesConfig,
} from '../utils/offlineIntelligence';

const VALID_AUTO_TABS = ['briefing', 'alerts', 'local-ai', 'scholarships', 'quality', 'matrix'] as const;
const VALID_SCHOLARSHIP_FILTERS = ['unmarked', 'eligible', 'flagged'] as const;

const CASTE_PRESETS = ['SC', 'ST', 'BC-A', 'BC-B', 'BC-C', 'BC-D', 'BC-E', 'EBC', 'KAPU', 'MINORITY', 'OC'];
const QUOTA_PRESETS = ['Convener', 'Management', 'Spot'];
const ROMAN_SEM = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

function formatIsoDate(iso: string): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '—';
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export const AutomationView: React.FC = () => {
  const {
    students,
    activeStudents,
    results,
    examSchedules,
    hasPermission,
    currentRoute,
    historyState,
    navigationNonce,
    navigate,
    updateRouteQuery,
    consumeRowHighlight,
    resetRouteFilters,
    bulkApplyStudentPatches,
    autoTidyRecords,
    fetchAutomationSettings,
    saveAutomationSettings,
    showToast,
  } = useRecords();

  const canEdit = hasPermission('canEdit');
  const qObj = useMemo(
    () => (currentRoute.routeKey === 'automation' ? currentRoute.query : {}),
    [currentRoute.routeKey, currentRoute.query],
  );
  const tab = parseEnumParam(qObj.tab, VALID_AUTO_TABS, 'briefing');
  const scholarshipFilter = parseEnumParam(qObj.sch, VALID_SCHOLARSHIP_FILTERS, 'unmarked');
  const [rules, setRules] = useState<ScholarshipRulesConfig>(() => loadScholarshipRules());
  const [applyingAction, setApplyingAction] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchAutomationSettings()
      .then((settings) => {
        if (cancelled || !settings?.scholarshipRules) return;
        setRules(settings.scholarshipRules);
        saveScholarshipRules(settings.scholarshipRules);
      })
      .catch(() => {
        // fallback to cached local rules if offline
      });
    return () => {
      cancelled = true;
    };
  }, [fetchAutomationSettings]);

  const updateAutoQuery = useCallback(
    (patch: Record<string, string | number | boolean | null | undefined>) => {
      if (currentRoute.routeKey !== 'automation') return;
      updateRouteQuery({ ...qObj, ...patch });
    },
    [currentRoute.routeKey, qObj, updateRouteQuery],
  );

  useRouteRestoration({
    routeKey: 'automation',
    ready: true,
    historyState,
    navigationNonce,
    onConsumeHighlight: consumeRowHighlight,
  });

  const scholarshipReport = useMemo(
    () => evaluateScholarshipEligibility(activeStudents, rules),
    [activeStudents, rules],
  );

  // Use raw non-deleted students so stale stored studentClass values are accurately detected
  const qualityReport = useMemo(() => detectStudentAnomalies(students), [students]);

  const orgMatrix = useMemo(
    () => buildOrganizationMatrix(activeStudents),
    [activeStudents],
  );

  const examForecast = useMemo(
    () => analyzeExamTurnaround(examSchedules),
    [examSchedules],
  );

  const actionQueue = useMemo(
    () =>
      generateAdminActionQueue({
        students: activeStudents,
        results,
        examSchedules,
        scholarshipReport,
        qualityReport,
        examForecast,
      }),
    [activeStudents, results, examSchedules, scholarshipReport, qualityReport, examForecast],
  );

  const updateRules = (next: ScholarshipRulesConfig) => {
    setRules(next);
    saveScholarshipRules(next);
    if (canEdit) {
      void saveAutomationSettings({ scholarshipRules: next }).catch(() => {
        // cached locally if request fails
      });
    }
  };

  const toggleRuleToken = (field: 'eligibleCastes' | 'eligibleQuotas', token: string) => {
    const cur = rules[field];
    const nextList = cur.includes(token)
      ? cur.filter((x) => x !== token)
      : [...cur, token];
    updateRules({ ...rules, [field]: nextList });
  };

  const handleApplyScholarshipEligible = async () => {
    if (!canEdit || scholarshipReport.unmarkedEligible.length === 0) return;
    setApplyingAction('scholarship');
    try {
      await bulkApplyStudentPatches(
        scholarshipReport.unmarkedEligible.map((item) => ({
          studentId: item.student.id,
          patch: { scholarship: 'Yes' },
        })),
        'Offline Scholarship Rule Engine: marked eligible candidates as Yes',
      );
    } finally {
      setApplyingAction(null);
    }
  };

  const handleSyncStaleClassifications = async () => {
    if (!canEdit || qualityReport.staleClassifications.length === 0) return;
    setApplyingAction('classifications');
    try {
      await bulkApplyStudentPatches(
        qualityReport.staleClassifications.map((item) => ({
          studentId: item.student.id,
          patch: {
            studentClass: item.expectedClass,
            percentage: item.expectedPercentage,
          },
        })),
        'Offline Academic Engine: synchronized CGPA classifications & percentages',
      );
    } finally {
      setApplyingAction(null);
    }
  };

  const handleExportScholarshipList = () => {
    const rows = [
      ...scholarshipReport.unmarkedEligible,
      ...scholarshipReport.alignedEligible,
    ].map((e, idx) => ({
      'S.No': idx + 1,
      'Register No.': e.student.regNo,
      'Full Name': e.student.fullName,
      Course: e.student.course,
      Batch: e.student.batch,
      Caste: e.student.caste || '',
      'Special Category': e.student.specialCategory || '',
      'Admission Quota': e.student.admissionCategory || '',
      CGPA: e.student.cgpa > 0 ? e.student.cgpa.toFixed(2) : '',
      Arrears: e.student.arrearsCount,
      'Currently Marked': e.student.scholarship || 'Not Set',
      'Matched Criteria': e.matchedReasons.join('; '),
    }));
    if (rows.length === 0) {
      showToast('No eligible scholarship students to export.');
      return;
    }
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Scholarship Eligible');
    XLSX.writeFile(wb, `RGIL_Scholarship_Eligible_${new Date().toISOString().slice(0, 10)}.xlsx`);
    showToast(`Exported ${rows.length} scholarship-eligible student records.`);
  };

  const displayedScholarshipRows = useMemo(() => {
    if (scholarshipFilter === 'unmarked') return scholarshipReport.unmarkedEligible;
    if (scholarshipFilter === 'flagged') return scholarshipReport.markedButIneligible;
    return [...scholarshipReport.unmarkedEligible, ...scholarshipReport.alignedEligible];
  }, [scholarshipFilter, scholarshipReport]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <header className="flex flex-col md:flex-row md:items-end justify-between gap-4 pb-4 border-b border-light-outline-variant">
        <div>
          <h1 className="font-headline text-headline-lg text-light-on-surface">
            Offline Automation &amp; Academic Insights
          </h1>
          <p className="font-body text-body-md text-light-on-surface-variant mt-0.5">
            Local rule engine for scholarship eligibility, duplicate detection, CGPA classification sync, cohort organization, and examination planning.
          </p>
        </div>
        <div className="inline-flex flex-wrap rounded-sm border border-light-outline-variant bg-light-surface-container-lowest p-0.5">
          {(
            [
              { id: 'briefing', label: 'Daily Brief & Undo' },
              { id: 'alerts', label: `Tasks & Forecast (${actionQueue.length})` },
              { id: 'local-ai', label: 'Local AI (Ollama)' },
              { id: 'scholarships', label: `Scholarships (${scholarshipReport.eligibleCount})` },
              { id: 'quality', label: `Data Quality (${qualityReport.totalAnomalies})` },
              { id: 'matrix', label: `Cohort Matrix (${orgMatrix.length})` },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => updateAutoQuery({ tab: item.id === 'briefing' ? undefined : item.id })}
              className={`px-3 py-1.5 rounded-xs font-label text-label-md transition-colors cursor-pointer ${
                tab === item.id
                  ? 'bg-light-primary text-light-on-primary'
                  : 'text-light-on-surface-variant hover:text-light-on-surface'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </header>

      {/* 4 Summary KPIs */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-4">
          <p className="font-label text-label-md uppercase text-light-on-surface-variant">
            Data Completeness
          </p>
          <p className="font-headline text-headline-lg text-light-on-surface tabular-nums mt-1">
            {qualityReport.completenessScore}%
          </p>
          <p className="font-body text-body-sm text-light-on-surface-variant mt-1">
            Across 8 critical student fields
          </p>
        </div>

        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-4">
          <p className="font-label text-label-md uppercase text-light-on-surface-variant">
            Rule-Eligible Scholarships
          </p>
          <p className="font-headline text-headline-lg text-light-primary tabular-nums mt-1">
            {scholarshipReport.eligibleCount}
          </p>
          <p className="font-body text-body-sm text-light-on-surface-variant mt-1 tabular-nums">
            {scholarshipReport.unmarkedEligible.length} unmarked ·{' '}
            {scholarshipReport.markedButIneligible.length} flagged
          </p>
        </div>

        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-4">
          <p className="font-label text-label-md uppercase text-light-on-surface-variant">
            Anomalies &amp; Duplicates
          </p>
          <p className="font-headline text-headline-lg text-light-error tabular-nums mt-1">
            {qualityReport.totalAnomalies}
          </p>
          <p className="font-body text-body-sm text-light-on-surface-variant mt-1 tabular-nums">
            {qualityReport.duplicates.length} dup groups · {qualityReport.batchMismatches.length}{' '}
            batch mismatches
          </p>
        </div>

        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-4">
          <p className="font-label text-label-md uppercase text-light-on-surface-variant">
            Avg. Result Turnaround
          </p>
          <p className="font-headline text-headline-lg text-success tabular-nums mt-1">
            {examForecast.overallAvgDays !== null ? `${examForecast.overallAvgDays} days` : '—'}
          </p>
          <p className="font-body text-body-sm text-light-on-surface-variant mt-1 tabular-nums">
            {examForecast.declaredCount} declared · {examForecast.pendingPredictions.length}{' '}
            tracked
          </p>
        </div>
      </section>

      {/* TAB 0: DAILY BRIEFING & ACTION / UNDO JOURNAL */}
      {tab === 'briefing' && <AutomationBriefingPanel />}

      {/* TAB 1: ACTION QUEUE & EXAM FORECAST */}
      {tab === 'alerts' && (
        <div className="grid grid-cols-1 lg:grid-cols-5 gap-5">
          {/* Action Queue */}
          <section className="lg:col-span-3 bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden">
            <div className="px-5 py-3.5 border-b border-light-outline-variant flex items-center justify-between">
              <div>
                <h2 className="font-title text-title-md text-light-on-surface">
                  Pending Administrative Tasks &amp; Suggestions
                </h2>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Generated locally from student, result, and examination tables.
                </p>
              </div>
              {canEdit && (
                <button
                  type="button"
                  onClick={() => void autoTidyRecords()}
                  className="px-3 py-1.5 rounded-sm border border-light-outline-variant text-light-primary hover:bg-light-surface-container-low font-label text-label-md cursor-pointer"
                >
                  Auto-tidy spellings
                </button>
              )}
            </div>

            <div className="divide-y divide-light-outline-variant">
              {actionQueue.length === 0 ? (
                <div className="p-8 text-center">
                  <p className="font-title text-title-sm text-success">
                    All automated checks passed
                  </p>
                  <p className="font-body text-body-md text-light-on-surface-variant mt-1">
                    No pending duplicates, mismatched batches, unmarked scholarships, or overdue results.
                  </p>
                </div>
              ) : (
                actionQueue.map((alert) => (
                  <div
                    key={alert.id}
                    className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className={`h-2 w-2 rounded-full shrink-0 ${
                            alert.priority === 'high'
                              ? 'bg-light-error'
                              : alert.priority === 'medium'
                                ? 'bg-warning'
                                : 'bg-light-primary'
                          }`}
                        />
                        <span className="font-label text-label-sm uppercase text-light-on-surface-variant">
                          {alert.category}
                        </span>
                      </div>
                      <p className="font-body text-body-md font-semibold text-light-on-surface mt-0.5">
                        {alert.title}
                      </p>
                      <p className="font-body text-body-sm text-light-on-surface-variant mt-0.5">
                        {alert.detail}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (alert.id === 'unmarked-scholarship') {
                          updateAutoQuery({ tab: 'scholarships' });
                        } else if (
                          alert.id === 'duplicate-records' ||
                          alert.id === 'batch-course-mismatch' ||
                          alert.id === 'stale-classifications'
                        ) {
                          updateAutoQuery({ tab: 'quality' });
                        } else {
                          navigate(alert.targetPage);
                        }
                      }}
                      className="px-3 py-1.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant text-light-primary hover:border-light-primary font-label text-label-md shrink-0 cursor-pointer"
                    >
                      {alert.ctaLabel}
                    </button>
                  </div>
                ))
              )}
            </div>
          </section>

          {/* Historical Exam Planning & Turnaround Forecast */}
          <section className="lg:col-span-2 bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden flex flex-col">
            <div className="px-5 py-3.5 border-b border-light-outline-variant flex items-center justify-between">
              <div>
                <h2 className="font-title text-title-md text-light-on-surface">
                  Examination Turnaround Forecast
                </h2>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Expected result release dates from historical exam data.
                </p>
              </div>
              <button
                type="button"
                onClick={() => navigate('exams')}
                className="font-label text-label-md text-light-primary hover:underline cursor-pointer"
              >
                Manage
              </button>
            </div>

            <div className="p-4 space-y-4 flex-1">
              {examForecast.declaredCount > 0 ? (
                <div className="grid grid-cols-3 gap-2 text-center bg-light-surface-container-low rounded p-3">
                  <div>
                    <p className="font-label text-label-sm text-light-on-surface-variant">Average</p>
                    <p className="font-mono text-title-md font-bold text-light-primary tabular-nums">
                      {examForecast.overallAvgDays}d
                    </p>
                  </div>
                  <div>
                    <p className="font-label text-label-sm text-light-on-surface-variant">Fastest</p>
                    <p className="font-mono text-title-md font-bold text-success tabular-nums">
                      {examForecast.fastestDays}d
                    </p>
                  </div>
                  <div>
                    <p className="font-label text-label-sm text-light-on-surface-variant">Longest</p>
                    <p className="font-mono text-title-md font-bold text-light-on-surface tabular-nums">
                      {examForecast.slowestDays}d
                    </p>
                  </div>
                </div>
              ) : (
                <p className="font-body text-body-sm text-light-on-surface-variant bg-light-surface-container-low rounded p-3">
                  Record at least one historical examination with a Result Declaration Date to activate automatic turnaround forecasting.
                </p>
              )}

              <div className="divide-y divide-light-outline-variant">
                {examForecast.pendingPredictions.length === 0 ? (
                  <p className="py-4 text-center font-body text-body-sm text-light-on-surface-variant">
                    No active or upcoming exams awaiting results.
                  </p>
                ) : (
                  examForecast.pendingPredictions.slice(0, 6).map((p) => (
                    <div key={p.exam.id} className="py-2.5 flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-body text-body-md font-semibold text-light-on-surface truncate">
                          {p.exam.batch} · Sem {ROMAN_SEM[p.exam.semester] || p.exam.semester}
                        </p>
                        <p className="font-body text-body-sm text-light-on-surface-variant">
                          Last exam: {formatIsoDate(p.exam.lastExamDate)}
                        </p>
                      </div>
                      <div className="text-right shrink-0 tabular-nums">
                        {p.daysElapsed >= 0 ? (
                          <p
                            className={`font-mono text-label-md font-semibold ${
                              p.isOverdue ? 'text-light-error' : 'text-warning'
                            }`}
                          >
                            Day {p.daysElapsed}
                            {p.isOverdue ? ' (Overdue)' : ''}
                          </p>
                        ) : (
                          <p className="font-mono text-label-md text-light-primary">
                            In {Math.abs(p.daysElapsed)}d
                          </p>
                        )}
                        {p.predictedResultDate && (
                          <p className="font-body text-label-sm text-light-on-surface-variant">
                            Est. {formatIsoDate(p.predictedResultDate)}
                          </p>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </section>
        </div>
      )}

      {/* TAB 2: CONFIGURABLE SCHOLARSHIP ELIGIBILITY ENGINE */}
      {tab === 'scholarships' && (
        <div className="space-y-5">
          {/* Editable Rule Panel */}
          <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-title text-title-md text-light-on-surface">
                  Configurable Scholarship Eligibility Rules
                </h2>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Adjust eligibility criteria below. Changes evaluate all {activeStudents.length} active students instantly offline.
                </p>
              </div>
              <button
                type="button"
                onClick={() => updateRules({ ...DEFAULT_SCHOLARSHIP_RULES })}
                className="font-label text-label-md text-light-primary hover:underline cursor-pointer"
              >
                Reset defaults
              </button>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              <div>
                <p className="font-label text-label-md text-light-on-surface-variant mb-2">
                  Eligible Caste Categories
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {CASTE_PRESETS.map((c) => {
                    const active = rules.eligibleCastes.includes(c);
                    return (
                      <button
                        key={c}
                        type="button"
                        onClick={() => toggleRuleToken('eligibleCastes', c)}
                        className={`px-2.5 py-1 rounded-xs text-xs font-semibold border cursor-pointer ${
                          active
                            ? 'bg-light-primary text-light-on-primary border-light-primary'
                            : 'bg-white text-light-on-surface-variant border-light-outline-variant hover:border-light-primary'
                        }`}
                      >
                        {c}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <p className="font-label text-label-md text-light-on-surface-variant mb-2">
                  Eligible Admission Quotas
                </p>
                <div className="flex flex-wrap gap-1.5 mb-3">
                  {QUOTA_PRESETS.map((q) => {
                    const active = rules.eligibleQuotas.includes(q);
                    return (
                      <button
                        key={q}
                        type="button"
                        onClick={() => toggleRuleToken('eligibleQuotas', q)}
                        className={`px-2.5 py-1 rounded-xs text-xs font-semibold border cursor-pointer ${
                          active
                            ? 'bg-light-primary text-light-on-primary border-light-primary'
                            : 'bg-white text-light-on-surface-variant border-light-outline-variant hover:border-light-primary'
                        }`}
                      >
                        {q}
                      </button>
                    );
                  })}
                </div>
                <div className="space-y-1.5 text-xs text-light-on-surface">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={rules.includeEwsSpecialCategory}
                      onChange={(e) =>
                        updateRules({ ...rules, includeEwsSpecialCategory: e.target.checked })
                      }
                    />
                    Include EWS Special Category students
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={rules.requireAadhaar}
                      onChange={(e) =>
                        updateRules({ ...rules, requireAadhaar: e.target.checked })
                      }
                    />
                    Require verified Aadhaar number on file
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={rules.excludeDiscontinued}
                      onChange={(e) =>
                        updateRules({ ...rules, excludeDiscontinued: e.target.checked })
                      }
                    />
                    Exclude Discontinued students
                  </label>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 content-start">
                <div>
                  <label className="block font-label text-label-md text-light-on-surface-variant mb-1">
                    Max Arrears (-1 = any)
                  </label>
                  <input
                    type="number"
                    min={-1}
                    max={20}
                    value={rules.maxArrearsAllowed}
                    onChange={(e) =>
                      updateRules({
                        ...rules,
                        maxArrearsAllowed: Number(e.target.value),
                      })
                    }
                    className="w-full px-3 py-1.5 text-xs rounded-sm border border-light-outline-variant tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-label text-label-md text-light-on-surface-variant mb-1">
                    Min CGPA (0 = none)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={10}
                    step={0.5}
                    value={rules.minCgpa}
                    onChange={(e) =>
                      updateRules({
                        ...rules,
                        minCgpa: Number(e.target.value),
                      })
                    }
                    className="w-full px-3 py-1.5 text-xs rounded-sm border border-light-outline-variant tabular-nums"
                  />
                </div>
              </div>
            </div>
          </section>

          {/* Matching Table */}
          <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden">
            <div className="px-5 py-3.5 border-b border-light-outline-variant flex flex-wrap items-center justify-between gap-3">
              <div className="inline-flex rounded-sm border border-light-outline-variant p-0.5">
                <button
                  type="button"
                  onClick={() => updateAutoQuery({ sch: undefined })}
                  className={`px-3 py-1 text-xs font-semibold rounded-xs cursor-pointer ${
                    scholarshipFilter === 'unmarked'
                      ? 'bg-light-primary text-light-on-primary'
                      : 'text-light-on-surface-variant'
                  }`}
                >
                  Unmarked Eligible ({scholarshipReport.unmarkedEligible.length})
                </button>
                <button
                  type="button"
                  onClick={() => updateAutoQuery({ sch: 'eligible' })}
                  className={`px-3 py-1 text-xs font-semibold rounded-xs cursor-pointer ${
                    scholarshipFilter === 'eligible'
                      ? 'bg-light-primary text-light-on-primary'
                      : 'text-light-on-surface-variant'
                  }`}
                >
                  All Rule-Eligible ({scholarshipReport.eligibleCount})
                </button>
                <button
                  type="button"
                  onClick={() => updateAutoQuery({ sch: 'flagged' })}
                  className={`px-3 py-1 text-xs font-semibold rounded-xs cursor-pointer ${
                    scholarshipFilter === 'flagged'
                      ? 'bg-light-primary text-light-on-primary'
                      : 'text-light-on-surface-variant'
                  }`}
                >
                  Marked Yes · Review ({scholarshipReport.markedButIneligible.length})
                </button>
              </div>

              <div className="flex items-center gap-2">
                {scholarshipFilter !== 'unmarked' && (
                  <button
                    type="button"
                    onClick={() => resetRouteFilters('automation', { tab: 'scholarships' })}
                    className="px-3 py-1.5 rounded-sm border border-light-outline-variant text-light-primary font-label text-label-md hover:bg-light-surface-container-low cursor-pointer"
                  >
                    Reset filters
                  </button>
                )}
                {canEdit && scholarshipReport.unmarkedEligible.length > 0 && (
                  <button
                    type="button"
                    disabled={applyingAction === 'scholarship'}
                    onClick={() => void handleApplyScholarshipEligible()}
                    className="px-3.5 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md hover:bg-light-primary-container disabled:opacity-50 cursor-pointer"
                  >
                    {applyingAction === 'scholarship'
                      ? 'Updating…'
                      : `Mark ${scholarshipReport.unmarkedEligible.length} Eligible as "Yes"`}
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleExportScholarshipList}
                  className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant text-light-primary font-label text-label-md hover:bg-light-surface-container-low cursor-pointer"
                >
                  Export Excel
                </button>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-light-surface-container-low text-light-on-surface-variant border-b border-light-outline-variant">
                  <tr>
                    <th className="py-2.5 px-4 text-left font-semibold">Student</th>
                    <th className="py-2.5 px-3 text-left font-semibold">Course &amp; Batch</th>
                    <th className="py-2.5 px-3 text-left font-semibold">Caste / Quota</th>
                    <th className="py-2.5 px-3 text-right font-semibold">CGPA / Arrears</th>
                    <th className="py-2.5 px-3 text-left font-semibold">Current Tag</th>
                    <th className="py-2.5 px-4 text-left font-semibold">Rule Assessment</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-outline-variant">
                  {displayedScholarshipRows.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-light-on-surface-variant">
                        No students in this category under the active scholarship rules.
                      </td>
                    </tr>
                  ) : (
                    displayedScholarshipRows.slice(0, 120).map((item) => (
                      <tr
                        key={item.student.id}
                        data-nav-row-id={item.student.id}
                        onClick={() =>
                          navigate('student-details', {
                            studentId: item.student.id,
                            rowId: item.student.id,
                            peerStudentIds: displayedScholarshipRows
                              .slice(0, 120)
                              .map((r) => r.student.id),
                          })
                        }
                        className="hover:bg-light-surface-container-low cursor-pointer"
                      >
                        <td className="py-2.5 px-4">
                          <p className="font-semibold text-light-on-surface">{item.student.fullName}</p>
                          <p className="font-mono text-[11px] text-light-on-surface-variant">
                            {item.student.regNo}
                          </p>
                        </td>
                        <td className="py-2.5 px-3">
                          <p className="text-light-on-surface">{item.student.course}</p>
                          <p className="text-[11px] text-light-on-surface-variant tabular-nums">
                            {item.student.batch}
                          </p>
                        </td>
                        <td className="py-2.5 px-3">
                          <p className="text-light-on-surface">
                            {item.student.caste || '—'}
                            {item.student.specialCategory && item.student.specialCategory !== 'None'
                              ? ` · ${item.student.specialCategory}`
                              : ''}
                          </p>
                          <p className="text-[11px] text-light-on-surface-variant">
                            {item.student.admissionCategory || 'Quota —'}
                          </p>
                        </td>
                        <td className="py-2.5 px-3 text-right tabular-nums">
                          <p className="font-mono font-semibold">
                            {item.student.cgpa > 0 ? item.student.cgpa.toFixed(2) : '—'}
                          </p>
                          <p className="text-[11px] text-light-on-surface-variant">
                            {item.student.arrearsCount} arrears
                          </p>
                        </td>
                        <td className="py-2.5 px-3 font-semibold text-light-on-surface">
                          {item.student.scholarship || 'Unset'}
                        </td>
                        <td className="py-2.5 px-4">
                          {item.eligibleByRules ? (
                            <span className="text-success font-semibold">
                              Eligible ({item.matchedReasons.join(', ')})
                            </span>
                          ) : (
                            <span className="text-light-error">
                              {item.failedReasons.join('; ')}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* TAB 3: DATA QUALITY, DUPLICATES & CLASSIFICATION SYNC */}
      {tab === 'quality' && (
        <div className="space-y-5">
          {/* Classification Sync Banner */}
          <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="font-title text-title-md text-light-on-surface">
                CGPA Classification &amp; Percentage Verification
              </h2>
              <p className="font-body text-body-sm text-light-on-surface-variant mt-0.5">
                University criteria: Distinction (&ge;7.00), First Class (6.00–6.99), Second Class (5.00–5.99), Pass (4.00–4.99), Fail (&lt;4.00).{' '}
                <strong className="text-light-on-surface">
                  {qualityReport.staleClassifications.length} stored record(s)
                </strong>{' '}
                need database synchronization.
              </p>
            </div>
            {canEdit && qualityReport.staleClassifications.length > 0 && (
              <button
                type="button"
                disabled={applyingAction === 'classifications'}
                onClick={() => void handleSyncStaleClassifications()}
                className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md hover:bg-light-primary-container disabled:opacity-50 shrink-0 cursor-pointer"
              >
                {applyingAction === 'classifications'
                  ? 'Syncing…'
                  : `Sync ${qualityReport.staleClassifications.length} Record(s)`}
              </button>
            )}
          </section>

          {/* Duplicate Groups */}
          <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden">
            <div className="px-5 py-3.5 border-b border-light-outline-variant">
              <h2 className="font-title text-title-md text-light-on-surface">
                Potential Duplicate Student Records ({qualityReport.duplicates.length} groups)
              </h2>
            </div>
            {qualityReport.duplicates.length === 0 ? (
              <p className="p-6 text-center font-body text-body-sm text-success">
                No duplicate Aadhaar numbers, LAWCET hall tickets, mobile numbers, or identity records detected.
              </p>
            ) : (
              <div className="divide-y divide-light-outline-variant">
                {qualityReport.duplicates.map((grp, idx) => (
                  <div key={idx} className="p-4 space-y-2">
                    <p className="text-xs font-bold text-light-error">
                      Duplicate {grp.reason}: <span className="font-mono">{grp.key}</span> (
                      {grp.students.length} records)
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                      {grp.students.map((st) => (
                        <button
                          key={st.id}
                          type="button"
                          data-nav-row-id={st.id}
                          onClick={() =>
                            navigate('student-details', {
                              studentId: st.id,
                              rowId: st.id,
                              peerStudentIds: grp.students.map((s) => s.id),
                            })
                          }
                          className="text-left p-2.5 rounded-sm border border-light-outline-variant hover:border-light-primary bg-light-surface-container-low cursor-pointer"
                        >
                          <p className="text-xs font-semibold text-light-on-surface truncate">
                            {st.fullName}
                          </p>
                          <p className="text-[11px] font-mono text-light-on-surface-variant">
                            {st.regNo} · {st.batch}
                          </p>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Course / Batch Mismatches & Missing Fields */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden">
              <div className="px-5 py-3.5 border-b border-light-outline-variant">
                <h2 className="font-title text-title-md text-light-on-surface">
                  Course / Batch Span Mismatches ({qualityReport.batchMismatches.length})
                </h2>
              </div>
              {qualityReport.batchMismatches.length === 0 ? (
                <p className="p-6 text-center font-body text-body-sm text-success">
                  All enrolled students match their course duration (5-year B.A. LL.B. / 3-year LL.B.).
                </p>
              ) : (
                <div className="divide-y divide-light-outline-variant max-h-80 overflow-y-auto">
                  {qualityReport.batchMismatches.map((m) => (
                    <button
                      key={m.student.id}
                      type="button"
                      data-nav-row-id={m.student.id}
                      onClick={() =>
                        navigate('student-details', {
                          studentId: m.student.id,
                          rowId: m.student.id,
                          peerStudentIds: qualityReport.batchMismatches.map((x) => x.student.id),
                        })
                      }
                      className="w-full px-4 py-2.5 text-left hover:bg-light-surface-container-low flex items-center justify-between gap-3 cursor-pointer"
                    >
                      <div>
                        <p className="text-xs font-semibold text-light-on-surface">
                          {m.student.fullName} ({m.student.regNo})
                        </p>
                        <p className="text-[11px] text-light-error">{m.issue}</p>
                      </div>
                      <span className="text-xs font-semibold text-light-primary shrink-0">
                        Open
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>

            <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden">
              <div className="px-5 py-3.5 border-b border-light-outline-variant flex items-center justify-between">
                <h2 className="font-title text-title-md text-light-on-surface">
                  Missing Information Summary
                </h2>
                <button
                  type="button"
                  onClick={() => navigate('corrections')}
                  className="font-label text-label-md text-light-primary hover:underline cursor-pointer"
                >
                  Open Corrections
                </button>
              </div>
              <div className="divide-y divide-light-outline-variant">
                {qualityReport.missingFields.length === 0 ? (
                  <p className="p-6 text-center font-body text-body-sm text-success">
                    All critical profile fields are populated.
                  </p>
                ) : (
                  qualityReport.missingFields.map((mf) => {
                    const pct =
                      activeStudents.length > 0
                        ? Math.round((mf.count / activeStudents.length) * 100)
                        : 0;
                    return (
                      <div
                        key={mf.field}
                        className="px-5 py-2.5 flex items-center justify-between gap-3 text-xs"
                      >
                        <span className="font-medium text-light-on-surface">{mf.field}</span>
                        <span className="font-mono tabular-nums text-light-on-surface-variant">
                          {mf.count} missing ({pct}%)
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </section>
          </div>
        </div>
      )}

      {/* TAB 4: AUTOMATIC COHORT ORGANIZATION MATRIX */}
      {tab === 'matrix' && (
        <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden">
          <div className="px-5 py-3.5 border-b border-light-outline-variant">
            <h2 className="font-title text-title-md text-light-on-surface">
              Automated Cohort Organization (Course · Batch · Classification · Quota · Category)
            </h2>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              Click any cohort row to view its filtered students list.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-light-surface-container-low text-light-on-surface-variant border-b border-light-outline-variant">
                <tr>
                  <th className="py-2.5 px-4 text-left font-semibold">Course &amp; Batch</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Active / Total</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Avg Sem</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Avg CGPA</th>
                  <th className="py-2.5 px-3 text-left font-semibold">CGPA Classes (D / 1st / 2nd / P / F)</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Admission Quotas</th>
                  <th className="py-2.5 px-4 text-left font-semibold">Caste / Special</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-light-outline-variant">
                {orgMatrix.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-light-on-surface-variant">
                      No student records available yet.
                    </td>
                  </tr>
                ) : (
                  orgMatrix.map((row) => (
                    <tr
                      key={`${row.course}-${row.batch}`}
                      onClick={() =>
                        navigate('students', {
                          preset: { course: row.course, batch: row.batch },
                        })
                      }
                      className="hover:bg-light-surface-container-low cursor-pointer"
                    >
                      <td className="py-3 px-4">
                        <p className="font-semibold text-light-on-surface">{row.course}</p>
                        <p className="text-[11px] text-light-on-surface-variant tabular-nums">
                          Batch {row.batch}
                        </p>
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums">
                        {row.active}/{row.total}
                        {row.discontinued > 0 && (
                          <span className="block text-[10px] text-light-error">
                            {row.discontinued} disc.
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums">
                        {row.avgSemesters.toFixed(1)}
                      </td>
                      <td className="py-3 px-3 text-right font-mono font-semibold tabular-nums text-light-primary">
                        {row.avgCgpa.toFixed(2)}
                      </td>
                      <td className="py-3 px-3 font-mono tabular-nums text-[11px]">
                        {row.distinctionCount} / {row.firstClassCount} / {row.secondClassCount} /{' '}
                        {row.passCount} /{' '}
                        <span className={row.failOrArrearsCount > 0 ? 'text-light-error font-semibold' : ''}>
                          {row.failOrArrearsCount}
                        </span>
                      </td>
                      <td className="py-3 px-3 text-[11px] text-light-on-surface-variant">
                        {Object.entries(row.quotaBreakdown)
                          .map(([k, v]) => `${k}: ${v}`)
                          .join(' · ')}
                      </td>
                      <td className="py-3 px-4 text-[11px] text-light-on-surface-variant">
                        {Object.entries(row.casteBreakdown)
                          .sort((a, b) => b[1] - a[1])
                          .slice(0, 4)
                          .map(([k, v]) => `${k}: ${v}`)
                          .join(' · ')}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* TAB 5: LOCAL OFFLINE LLM (OLLAMA · llama3.2:3b) */}
      {tab === 'local-ai' && <LocalLlmPanel />}
    </div>
  );
};
