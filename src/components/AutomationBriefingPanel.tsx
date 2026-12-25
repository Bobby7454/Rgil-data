import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  History,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import { useRecords } from '../context/RecordsContext';
import type {
  AutomationPrefsConfig,
  AutomationRunRecord,
  DailySummaryReport,
} from '../types/academic';

function formatInr(amount: number): string {
  return `₹${Number(amount || 0).toLocaleString('en-IN', {
    minimumFractionDigits: Number(amount) % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDateTimeShort(iso?: string | null): string {
  if (!iso) return 'Never';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatIsoDate(iso?: string | null): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '—';
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export const AutomationBriefingPanel: React.FC = () => {
  const {
    hasPermission,
    navigate,
    fetchDailySummary,
    fetchAutomationRuns,
    fetchAutomationRunDetail,
    runAutomationAutoCheck,
    undoAutomationRun,
    fetchAutomationSettings,
    saveAutomationSettings,
    showToast,
  } = useRecords();

  const canEdit = hasPermission('canEdit');

  const [summary, setSummary] = useState<DailySummaryReport | null>(null);
  const [runs, setRuns] = useState<AutomationRunRecord[]>([]);
  const [prefs, setPrefs] = useState<AutomationPrefsConfig>({
    autoLinkFeesOnStudentSave: true,
    autoSyncStaleClassifications: true,
    dailySummaryEnabled: true,
  });
  const [loading, setLoading] = useState(true);
  const [busyCheck, setBusyCheck] = useState(false);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [runDetailsById, setRunDetailsById] = useState<Record<string, AutomationRunRecord>>({});

  const loadAll = useCallback(
    async (forceRefreshSummary = false) => {
      setLoading(true);
      try {
        const [sum, runList, settings] = await Promise.all([
          fetchDailySummary(forceRefreshSummary),
          fetchAutomationRuns(30),
          fetchAutomationSettings(),
        ]);
        setSummary(sum);
        setRuns(runList);
        setPrefs(settings.prefs);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Unable to load daily automation summary.');
      } finally {
        setLoading(false);
      }
    },
    [fetchAutomationRuns, fetchAutomationSettings, fetchDailySummary, showToast],
  );

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  const handleRunAutoCheck = async () => {
    if (!canEdit || busyCheck) return;
    setBusyCheck(true);
    try {
      const res = await runAutomationAutoCheck();
      setSummary(res.summary);
      const updatedRuns = await fetchAutomationRuns(30);
      setRuns(updatedRuns);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Auto-check failed.');
    } finally {
      setBusyCheck(false);
    }
  };

  const handleTogglePref = async (key: keyof AutomationPrefsConfig) => {
    if (!canEdit) return;
    const next = { ...prefs, [key]: !prefs[key] };
    setPrefs(next);
    try {
      const saved = await saveAutomationSettings({ prefs: next });
      setPrefs(saved.prefs);
    } catch (err) {
      setPrefs(prefs);
      showToast(err instanceof Error ? err.message : 'Could not update setting.');
    }
  };

  const handleToggleInspect = async (runId: string) => {
    if (expandedRunId === runId) {
      setExpandedRunId(null);
      return;
    }
    setExpandedRunId(runId);
    if (!runDetailsById[runId]) {
      try {
        const detail = await fetchAutomationRunDetail(runId);
        setRunDetailsById((prev) => ({ ...prev, [runId]: detail }));
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Unable to load run details.');
      }
    }
  };

  const handleUndo = async (runId: string) => {
    if (!canEdit || undoingId) return;
    setUndoingId(runId);
    try {
      const res = await undoAutomationRun(runId);
      setRunDetailsById((prev) => ({ ...prev, [runId]: res.run }));
      await loadAll(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not undo automation run.');
    } finally {
      setUndoingId(null);
    }
  };

  if (loading && !summary) {
    return (
      <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-8 text-center font-body text-body-md text-light-on-surface-variant">
        Loading daily college operations briefing &amp; action journal…
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Top Action Bar */}
      <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="font-title text-title-md text-light-on-surface">
              Daily Office Briefing ({summary ? formatIsoDate(summary.summaryDate) : 'Today'})
            </h2>
            {summary && (
              <span className="text-[11px] font-mono text-light-on-surface-variant">
                Updated {formatDateTimeShort(summary.generatedAt)}
              </span>
            )}
          </div>
          <p className="font-body text-body-sm text-light-on-surface-variant mt-0.5">
            Fee counter sync, 15-day revaluation windows, data alerts, and reversible automatic actions.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadAll(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-sm border border-light-outline-variant text-light-on-surface hover:bg-light-surface-container-low font-label text-label-md cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh Brief
          </button>

          {canEdit && (
            <button
              type="button"
              disabled={busyCheck}
              onClick={() => void handleRunAutoCheck()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5" />
              {busyCheck ? 'Running Check…' : 'Run Auto-Link & Check'}
            </button>
          )}
        </div>
      </section>

      {summary && (
        <>
          {/* System Health Warnings (only if something needs attention) */}
          {(!summary.systemHealth.sessionSecretConfigured ||
            !summary.systemHealth.examFeeApiKeyConfigured) && (
            <section className="bg-amber-50 border border-amber-300 rounded p-4 flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
              <div className="text-xs text-amber-950 space-y-1">
                <p className="font-semibold">Server `.env` Configuration Notice</p>
                <p>
                  {!summary.systemHealth.sessionSecretConfigured &&
                    'SESSION_SECRET is missing (staff sessions reset when server restarts). '}
                  {!summary.systemHealth.examFeeApiKeyConfigured &&
                    'EXAM_FEE_API_KEY is missing in .env (match it with your Tampermonkey API_KEY).'}
                </p>
              </div>
            </section>
          )}

          {/* 3 Compact Operational Cards */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* 1. Fee Counter Summary */}
            <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-4 flex flex-col justify-between gap-3">
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="font-title text-title-sm text-light-on-surface">
                    Fee Counter Sync
                  </h3>
                  <button
                    type="button"
                    onClick={() => navigate('exam-fees')}
                    className="font-label text-label-sm text-light-primary hover:underline cursor-pointer"
                  >
                    Open Ledger
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2 bg-light-surface-container-low rounded p-2.5 text-xs">
                  <div>
                    <p className="text-[11px] text-light-on-surface-variant">Today</p>
                    <p className="font-mono font-bold text-light-on-surface tabular-nums">
                      {formatInr(summary.feeCounter.todayTotal)}
                    </p>
                    <p className="text-[11px] text-light-on-surface-variant tabular-nums">
                      {summary.feeCounter.todayCount} item(s)
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] text-light-on-surface-variant">Yesterday</p>
                    <p className="font-mono font-bold text-light-on-surface tabular-nums">
                      {formatInr(summary.feeCounter.yesterdayTotal)}
                    </p>
                    <p className="text-[11px] text-light-on-surface-variant tabular-nums">
                      {summary.feeCounter.yesterdayCount} item(s)
                    </p>
                  </div>
                </div>

                {summary.feeCounter.byHeadToday.length > 0 && (
                  <div className="space-y-1 text-xs">
                    {summary.feeCounter.byHeadToday.map((h) => (
                      <div key={h.feeHead} className="flex justify-between text-light-on-surface-variant">
                        <span>{h.feeHead} ({h.count})</span>
                        <span className="font-mono tabular-nums text-light-on-surface">
                          {formatInr(h.total)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="text-xs space-y-1 pt-1 border-t border-light-outline-variant/60">
                  <div className="flex justify-between">
                    <span className="text-light-on-surface-variant">Unmatched receipts</span>
                    <span
                      className={`font-mono font-semibold tabular-nums ${
                        summary.feeCounter.unmatchedCount > 0 ? 'text-light-error' : 'text-success'
                      }`}
                    >
                      {summary.feeCounter.unmatchedCount}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-light-on-surface-variant">Unallocated / Overpaid</span>
                    <span
                      className={`font-mono font-semibold tabular-nums ${
                        summary.feeCounter.unallocatedOrOverpaidCount > 0 ? 'text-warning' : 'text-success'
                      }`}
                    >
                      {summary.feeCounter.unallocatedOrOverpaidCount}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-light-on-surface-variant">Deleted (blocked re-sync)</span>
                    <span className="font-mono tabular-nums text-light-on-surface">
                      {summary.feeCounter.tombstonedCount}
                    </span>
                  </div>
                </div>
              </div>

              <p className="text-[11px] text-light-on-surface-variant">
                Last receipt sync: {formatDateTimeShort(summary.feeCounter.lastSyncedAt)}
              </p>
            </section>

            {/* 2. Exams & 15-Day Revaluation Deadlines */}
            <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-4 flex flex-col justify-between gap-3">
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="font-title text-title-sm text-light-on-surface">
                    Exams &amp; 15-Day Revaluation
                  </h3>
                  <button
                    type="button"
                    onClick={() => navigate('exams')}
                    className="font-label text-label-sm text-light-primary hover:underline cursor-pointer"
                  >
                    Examinations
                  </button>
                </div>

                <div className="flex items-center justify-between text-xs bg-light-surface-container-low rounded px-3 py-2">
                  <span>Open exam notifications</span>
                  <span className="font-mono font-bold text-light-primary tabular-nums">
                    {summary.examsAndRevaluation.openNotificationsCount}
                  </span>
                </div>

                {summary.examsAndRevaluation.activeRevaluationWindows.length === 0 ? (
                  <p className="text-xs text-light-on-surface-variant py-2">
                    No active 15-day revaluation windows today.
                  </p>
                ) : (
                  <div className="space-y-1.5 max-h-40 overflow-y-auto">
                    {summary.examsAndRevaluation.activeRevaluationWindows.map((w, idx) => (
                      <div
                        key={`${w.notificationId}-${w.courseKey}-${w.semester}-${idx}`}
                        className="text-xs p-2 rounded-xs border border-light-outline-variant bg-light-surface-container-low/60 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <p className="font-semibold text-light-on-surface truncate">
                            {w.courseKey} Sem {w.semester}
                          </p>
                          <p className="text-[11px] text-light-on-surface-variant">
                            Closes {formatIsoDate(w.revaluationEndDate)} · {w.paidCount}/{w.applicationsCount} paid
                          </p>
                        </div>
                        <span
                          className={`font-mono text-[11px] font-bold shrink-0 ${
                            w.daysRemaining <= 3 ? 'text-light-error' : 'text-light-primary'
                          }`}
                        >
                          {w.daysRemaining}d left
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="text-[11px] text-light-on-surface-variant flex justify-between pt-1 border-t border-light-outline-variant/60">
                <span>Overdue timetables awaiting results</span>
                <span className="font-mono font-semibold text-light-on-surface">
                  {summary.examsAndRevaluation.overdueExamSchedulesCount}
                </span>
              </div>
            </section>

            {/* 3. Quality Watchlist & System Status */}
            <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-4 flex flex-col justify-between gap-3">
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="font-title text-title-sm text-light-on-surface">
                    Records &amp; System Health
                  </h3>
                  <button
                    type="button"
                    onClick={() => navigate('corrections')}
                    className="font-label text-label-sm text-light-primary hover:underline cursor-pointer"
                  >
                    Corrections
                  </button>
                </div>

                <div className="text-xs space-y-1.5">
                  <div className="flex justify-between">
                    <span className="text-light-on-surface-variant">Active / Discontinued</span>
                    <span className="font-mono tabular-nums text-light-on-surface">
                      {summary.studentsAndQuality.activeStudents} /{' '}
                      <span className="text-light-error">{summary.studentsAndQuality.discontinuedCount}</span>
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-light-on-surface-variant">Stale CGPA classifications</span>
                    <span
                      className={`font-mono font-semibold tabular-nums ${
                        summary.studentsAndQuality.staleClassificationsCount > 0
                          ? 'text-warning'
                          : 'text-success'
                      }`}
                    >
                      {summary.studentsAndQuality.staleClassificationsCount}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-light-on-surface-variant">Duplicate ID groups</span>
                    <span
                      className={`font-mono font-semibold tabular-nums ${
                        summary.studentsAndQuality.duplicateGroupsCount > 0
                          ? 'text-light-error'
                          : 'text-success'
                      }`}
                    >
                      {summary.studentsAndQuality.duplicateGroupsCount}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-light-on-surface-variant">Counter name mismatches</span>
                    <span className="font-mono tabular-nums text-light-on-surface">
                      {summary.studentsAndQuality.nameMismatchReceiptsCount}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-light-on-surface-variant">Missing APAAR / Aadhaar / Mobile</span>
                    <span className="font-mono tabular-nums text-light-on-surface">
                      {summary.studentsAndQuality.missingApaarsCount} /{' '}
                      {summary.studentsAndQuality.missingAadhaarCount} /{' '}
                      {summary.studentsAndQuality.missingMobileCount}
                    </span>
                  </div>
                </div>
              </div>

              <div className="pt-2 border-t border-light-outline-variant/60 text-[11px] text-light-on-surface-variant flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
                  Ollama: <code className="font-mono">{summary.systemHealth.ollamaConfiguredModel}</code>
                </span>
                <span>2:00 AM Cloud Backup</span>
              </div>
            </section>
          </div>

          {/* Unmatched Waiting Receipts Quick List */}
          {summary.feeCounter.unmatchedReceipts.length > 0 && (
            <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden">
              <div className="px-4 py-3 border-b border-light-outline-variant flex items-center justify-between">
                <div>
                  <h3 className="font-title text-title-sm text-light-on-surface">
                    Waiting Unmatched Fee Receipts ({summary.feeCounter.unmatchedCount})
                  </h3>
                  <p className="font-body text-body-sm text-light-on-surface-variant">
                    These receipts auto-link as soon as the student roll number is uploaded or added.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => navigate('upload')}
                  className="font-label text-label-md text-light-primary hover:underline cursor-pointer"
                >
                  Upload Students
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-light-surface-container-low text-light-on-surface-variant border-b border-light-outline-variant">
                    <tr>
                      <th className="py-2 px-4 text-left font-semibold">Receipt No</th>
                      <th className="py-2 px-3 text-left font-semibold">Roll No</th>
                      <th className="py-2 px-3 text-left font-semibold">Student Name (Counter)</th>
                      <th className="py-2 px-3 text-left font-semibold">Fee Head</th>
                      <th className="py-2 px-3 text-left font-semibold">Date</th>
                      <th className="py-2 px-4 text-right font-semibold">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-light-outline-variant">
                    {summary.feeCounter.unmatchedReceipts.map((r) => (
                      <tr key={r.id}>
                        <td className="py-2 px-4 font-mono">{r.receiptNo}</td>
                        <td className="py-2 px-3 font-mono font-semibold">{r.rollNo}</td>
                        <td className="py-2 px-3">{r.studentName}</td>
                        <td className="py-2 px-3">{r.feeHead}</td>
                        <td className="py-2 px-3 font-mono">{formatIsoDate(r.receiptDate)}</td>
                        <td className="py-2 px-4 text-right font-mono font-semibold">
                          {formatInr(r.amount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}

      {/* Shared Automation Switches */}
      <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="font-title text-title-sm text-light-on-surface">
              Shared Office Automation Rules (Saved in Database)
            </h3>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              Every automatic action writes exact before/after snapshots to the Undo Journal below.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                disabled={!canEdit}
                checked={prefs.autoLinkFeesOnStudentSave}
                onChange={() => void handleTogglePref('autoLinkFeesOnStudentSave')}
              />
              <span>Auto-link waiting receipts on student import</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                disabled={!canEdit}
                checked={prefs.autoSyncStaleClassifications}
                onChange={() => void handleTogglePref('autoSyncStaleClassifications')}
              />
              <span>Sync stale CGPA class on auto-check</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                disabled={!canEdit}
                checked={prefs.dailySummaryEnabled}
                onChange={() => void handleTogglePref('dailySummaryEnabled')}
              />
              <span>Daily summary refresh</span>
            </label>
          </div>
        </div>
      </section>

      {/* Action & Undo Journal */}
      <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden">
        <div className="px-4 py-3.5 border-b border-light-outline-variant flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <History className="w-4 h-4 text-light-primary" />
            <div>
              <h3 className="font-title text-title-md text-light-on-surface">
                Automatic Action &amp; Undo Journal ({runs.length})
              </h3>
              <p className="font-body text-body-sm text-light-on-surface-variant">
                Inspect every automatic or bulk batch update and undo it in one click.
              </p>
            </div>
          </div>
        </div>

        {runs.length === 0 ? (
          <div className="p-8 text-center text-xs text-light-on-surface-variant">
            No automatic or batch runs logged yet. Runs appear here whenever fees auto-link or batch corrections execute.
          </div>
        ) : (
          <div className="divide-y divide-light-outline-variant">
            {runs.map((run) => {
              const isExpanded = expandedRunId === run.id;
              const detail = runDetailsById[run.id];
              return (
                <div key={run.id} className="p-4 space-y-2.5">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        {run.status === 'reverted' ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-light-on-surface-variant bg-light-surface-container-low px-2 py-0.5 rounded-xs border border-light-outline-variant">
                            <RotateCcw className="w-3 h-3" /> Undone
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded-xs border border-emerald-200">
                            <CheckCircle2 className="w-3 h-3" /> Applied ({run.affectedCount})
                          </span>
                        )}
                        <span className="font-body text-body-md font-semibold text-light-on-surface">
                          {run.title}
                        </span>
                      </div>
                      <p className="font-body text-body-sm text-light-on-surface-variant">
                        {run.summary} · By <span className="font-mono">{run.actorUsername}</span> ({run.triggerSource}) · {formatDateTimeShort(run.createdAt)}
                      </p>
                      {run.status === 'reverted' && run.revertedAt && (
                        <p className="text-[11px] text-light-on-surface-variant">
                          Undone by <span className="font-mono">{run.revertedBy}</span> on {formatDateTimeShort(run.revertedAt)}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleToggleInspect(run.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xs border border-light-outline-variant text-xs font-label text-light-on-surface hover:bg-light-surface-container-low cursor-pointer"
                      >
                        {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                        Inspect
                      </button>
                      {canEdit && run.status !== 'reverted' && (
                        <button
                          type="button"
                          disabled={undoingId === run.id}
                          onClick={() => void handleUndo(run.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xs border border-light-error/40 text-xs font-label text-light-error hover:bg-light-error-container cursor-pointer disabled:opacity-50"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          {undoingId === run.id ? 'Undoing…' : 'Undo'}
                        </button>
                      )}
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="bg-light-surface-container-low border border-light-outline-variant rounded-sm overflow-x-auto">
                      {!detail ? (
                        <p className="p-3 text-xs text-light-on-surface-variant">Loading changed records…</p>
                      ) : !detail.items || detail.items.length === 0 ? (
                        <p className="p-3 text-xs text-light-on-surface-variant">No item rows recorded.</p>
                      ) : (
                        <table className="w-full text-xs">
                          <thead className="border-b border-light-outline-variant text-light-on-surface-variant">
                            <tr>
                              <th className="py-2 px-3 text-left font-semibold">Record</th>
                              <th className="py-2 px-3 text-left font-semibold">Type</th>
                              <th className="py-2 px-3 text-left font-semibold">Action</th>
                              <th className="py-2 px-3 text-left font-semibold">State</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-light-outline-variant/60">
                            {detail.items.slice(0, 100).map((it) => (
                              <tr key={it.id}>
                                <td className="py-1.5 px-3 font-mono">{it.entityLabel}</td>
                                <td className="py-1.5 px-3">{it.entityType}</td>
                                <td className="py-1.5 px-3">{it.actionLabel}</td>
                                <td className="py-1.5 px-3 font-mono text-[11px]">
                                  {it.reverted ? 'Reverted' : 'Active'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
