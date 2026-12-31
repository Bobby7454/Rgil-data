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
  NeedsAttentionFeedPayload,
} from '../types/academic';
import {
  captureWindowScrollAnchor,
  formatLiveSyncTime,
  restoreWindowScrollAnchor,
} from '../utils/liveSync';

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
    fetchNeedsAttentionFeed,
    liveSyncStatus,
    liveLastSyncedAt,
    liveEventSeq,
    examFeeDiagnostics,
    fetchExamFeeDiagnostics,
    showToast,
  } = useRecords();

  const canEdit = hasPermission('canEdit');

  const [summary, setSummary] = useState<DailySummaryReport | null>(null);
  const [needsAttention, setNeedsAttention] = useState<NeedsAttentionFeedPayload | null>(null);
  const [runs, setRuns] = useState<AutomationRunRecord[]>([]);
  const [prefs, setPrefs] = useState<AutomationPrefsConfig>({
    autoLinkFeesOnStudentSave: true,
    autoSyncStaleClassifications: true,
    dailySummaryEnabled: true,
    autoIssueAckWhenPaid: true,
    autoIssueAckEnabledSince: undefined,
    walkinExactNameThreshold: 0.7,
    walkinConflictNameThreshold: 0.5,
    walkinTypoNameThreshold: 0.9,
    pendingRegNoMaxDays: 30,
    unmatchedWalkinMaxDays: 3,
  });
  const [thresholdDraft, setThresholdDraft] = useState({
    walkinExactNameThreshold: 0.7,
    walkinConflictNameThreshold: 0.5,
    walkinTypoNameThreshold: 0.9,
    pendingRegNoMaxDays: 30,
    unmatchedWalkinMaxDays: 3,
  });
  const [savingThresholds, setSavingThresholds] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busyCheck, setBusyCheck] = useState(false);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [runDetailsById, setRunDetailsById] = useState<Record<string, AutomationRunRecord>>({});

  const loadAll = useCallback(
    async (forceRefreshSummary = false) => {
      setLoading(true);
      try {
        const [sum, runList, settings, feed] = await Promise.all([
          fetchDailySummary(forceRefreshSummary),
          fetchAutomationRuns(30),
          fetchAutomationSettings(),
          fetchNeedsAttentionFeed().catch(() => null),
          fetchExamFeeDiagnostics(),
        ]);
        setSummary(sum);
        setRuns(runList);
        setPrefs(settings.prefs);
        setThresholdDraft({
          walkinExactNameThreshold: settings.prefs.walkinExactNameThreshold ?? 0.7,
          walkinConflictNameThreshold: settings.prefs.walkinConflictNameThreshold ?? 0.5,
          walkinTypoNameThreshold: settings.prefs.walkinTypoNameThreshold ?? 0.9,
          pendingRegNoMaxDays: settings.prefs.pendingRegNoMaxDays ?? 30,
          unmatchedWalkinMaxDays: settings.prefs.unmatchedWalkinMaxDays ?? 3,
        });
        if (feed) setNeedsAttention(feed);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Unable to load daily automation summary.');
      } finally {
        setLoading(false);
      }
    },
    [
      fetchAutomationRuns,
      fetchAutomationSettings,
      fetchDailySummary,
      fetchExamFeeDiagnostics,
      fetchNeedsAttentionFeed,
      showToast,
    ],
  );

  const refreshSilently = useCallback(async () => {
    const scrollY = captureWindowScrollAnchor();
    try {
      const [sum, runList, feed] = await Promise.all([
        fetchDailySummary(false).catch(() => null),
        fetchAutomationRuns(30).catch(() => null),
        fetchNeedsAttentionFeed().catch(() => null),
        fetchExamFeeDiagnostics(),
      ]);
      if (sum) setSummary(sum);
      if (runList) setRuns(runList);
      if (feed) setNeedsAttention(feed);
    } finally {
      restoreWindowScrollAnchor(scrollY);
    }
  }, [fetchAutomationRuns, fetchDailySummary, fetchExamFeeDiagnostics, fetchNeedsAttentionFeed]);

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  useEffect(() => {
    if (liveEventSeq <= 0) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const timer = window.setTimeout(() => {
      void refreshSilently();
    }, 150);
    return () => window.clearTimeout(timer);
  }, [liveEventSeq, refreshSilently]);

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

  const handleTogglePref = async (
    key:
      | 'autoLinkFeesOnStudentSave'
      | 'autoSyncStaleClassifications'
      | 'dailySummaryEnabled'
      | 'autoIssueAckWhenPaid',
  ) => {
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

  const handleSaveThresholds = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit || savingThresholds) return;
    setSavingThresholds(true);
    try {
      const next: AutomationPrefsConfig = {
        ...prefs,
        walkinExactNameThreshold: Number(thresholdDraft.walkinExactNameThreshold),
        walkinConflictNameThreshold: Number(thresholdDraft.walkinConflictNameThreshold),
        walkinTypoNameThreshold: Number(thresholdDraft.walkinTypoNameThreshold),
        pendingRegNoMaxDays: Math.round(Number(thresholdDraft.pendingRegNoMaxDays)),
        unmatchedWalkinMaxDays: Math.round(Number(thresholdDraft.unmatchedWalkinMaxDays)),
      };
      const saved = await saveAutomationSettings({ prefs: next });
      setPrefs(saved.prefs);
      setThresholdDraft({
        walkinExactNameThreshold: saved.prefs.walkinExactNameThreshold ?? 0.7,
        walkinConflictNameThreshold: saved.prefs.walkinConflictNameThreshold ?? 0.5,
        walkinTypoNameThreshold: saved.prefs.walkinTypoNameThreshold ?? 0.9,
        pendingRegNoMaxDays: saved.prefs.pendingRegNoMaxDays ?? 30,
        unmatchedWalkinMaxDays: saved.prefs.unmatchedWalkinMaxDays ?? 3,
      });
      const refreshedFeed = await fetchNeedsAttentionFeed().catch(() => null);
      if (refreshedFeed) setNeedsAttention(refreshedFeed);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not update automation thresholds.');
    } finally {
      setSavingThresholds(false);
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
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-title text-title-md text-light-on-surface">
              Daily Office Briefing ({summary ? formatIsoDate(summary.summaryDate) : 'Today'})
            </h2>
            {summary && (
              <span className="text-[11px] font-mono text-light-on-surface-variant">
                Updated {formatDateTimeShort(summary.generatedAt)}
              </span>
            )}
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-xs border border-light-outline-variant bg-light-surface-container-low font-label text-[11px] text-light-on-surface tabular-nums">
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
              <span className="font-mono text-light-on-surface-variant">
                Last synced {formatLiveSyncTime(liveLastSyncedAt || summary?.generatedAt)}
              </span>
            </span>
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

              <div className="space-y-1">
                <p className="text-[11px] text-light-on-surface-variant">
                  Last receipt sync: {formatDateTimeShort(summary.feeCounter.lastSyncedAt)}
                </p>
                <p className="text-[11px] font-mono text-light-on-surface-variant tabular-nums">
                  {examFeeDiagnostics && examFeeDiagnostics.sampleCount > 0
                    ? `Push timing: last ${examFeeDiagnostics.lastPushMs} ms (${examFeeDiagnostics.lastPushItems} item${examFeeDiagnostics.lastPushItems === 1 ? '' : 's'}) · avg ${examFeeDiagnostics.avgPushMs} ms · p95 ${examFeeDiagnostics.p95PushMs} ms`
                    : 'Push timing: awaiting live fee counter push'}
                </p>
              </div>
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

      {/* Needs Attention Feed (6 Identity & Fee Counter Categories) */}
      {needsAttention && (
        <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden">
          <div className="px-4 py-3 border-b border-light-outline-variant flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-title text-title-sm text-light-on-surface">
                Identity &amp; Fee Counter Needs Attention ({needsAttention.counts.total})
              </h3>
              <p className="font-body text-body-sm text-light-on-surface-variant">
                Pending Register Numbers (&gt;{needsAttention.thresholds.pendingRegNoMaxDays}d), duplicates, mapping conflicts, Aadhaar mismatches, and overdue walk-in receipts (&gt;{needsAttention.thresholds.unmatchedWalkinMaxDays}d).
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-label">
              <span
                className={`px-2 py-0.5 rounded-xs border ${
                  needsAttention.counts.pendingRegNoOverdue > 0
                    ? 'bg-amber-50 text-amber-900 border-amber-300'
                    : 'bg-light-surface-container-low text-light-on-surface-variant border-light-outline-variant'
                }`}
              >
                Pending Reg No: {needsAttention.counts.pendingRegNoOverdue}
              </span>
              <span
                className={`px-2 py-0.5 rounded-xs border ${
                  needsAttention.counts.duplicateRegNos > 0
                    ? 'bg-red-50 text-red-900 border-red-300'
                    : 'bg-light-surface-container-low text-light-on-surface-variant border-light-outline-variant'
                }`}
              >
                Duplicate Reg No: {needsAttention.counts.duplicateRegNos}
              </span>
              <span
                className={`px-2 py-0.5 rounded-xs border ${
                  needsAttention.counts.mappingConflicts > 0
                    ? 'bg-amber-50 text-amber-900 border-amber-300'
                    : 'bg-light-surface-container-low text-light-on-surface-variant border-light-outline-variant'
                }`}
              >
                Mapping Conflicts: {needsAttention.counts.mappingConflicts}
              </span>
              <span
                className={`px-2 py-0.5 rounded-xs border ${
                  needsAttention.counts.aadhaarConflicts > 0
                    ? 'bg-red-50 text-red-900 border-red-300'
                    : 'bg-light-surface-container-low text-light-on-surface-variant border-light-outline-variant'
                }`}
              >
                Aadhaar Conflicts: {needsAttention.counts.aadhaarConflicts}
              </span>
              <span
                className={`px-2 py-0.5 rounded-xs border ${
                  needsAttention.counts.invalidChecksumNoCandidate > 0
                    ? 'bg-amber-50 text-amber-900 border-amber-300'
                    : 'bg-light-surface-container-low text-light-on-surface-variant border-light-outline-variant'
                }`}
              >
                Invalid Checksum: {needsAttention.counts.invalidChecksumNoCandidate}
              </span>
              <span
                className={`px-2 py-0.5 rounded-xs border ${
                  needsAttention.counts.unmatchedWalkinOverdue > 0
                    ? 'bg-amber-50 text-amber-900 border-amber-300'
                    : 'bg-light-surface-container-low text-light-on-surface-variant border-light-outline-variant'
                }`}
              >
                Overdue Walk-ins: {needsAttention.counts.unmatchedWalkinOverdue}
              </span>
              <span
                className={`px-2 py-0.5 rounded-xs border ${
                  needsAttention.counts.overpaidOrUnallocatedReceipts > 0
                    ? 'bg-amber-50 text-amber-900 border-amber-300'
                    : 'bg-light-surface-container-low text-light-on-surface-variant border-light-outline-variant'
                }`}
              >
                Overpaid / Unallocated: {needsAttention.counts.overpaidOrUnallocatedReceipts}
              </span>
            </div>
          </div>

          {needsAttention.counts.total === 0 ? (
            <div className="p-6 text-center text-xs text-emerald-800">
              All 7 identity and fee-counter checks are clear.
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-light-outline-variant">
              <div className="p-3.5 space-y-3 text-xs">
                {needsAttention.aadhaarConflicts.length > 0 && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-red-900">
                        Aadhaar / Name Conflicts ({needsAttention.counts.aadhaarConflicts})
                      </span>
                      <button
                        type="button"
                        onClick={() => navigate('exam-fees')}
                        className="text-light-primary hover:underline font-label cursor-pointer"
                      >
                        Review in Exam Fees →
                      </button>
                    </div>
                    <div className="space-y-1 max-h-36 overflow-y-auto">
                      {needsAttention.aadhaarConflicts.slice(0, 8).map((c) => (
                        <div
                          key={c.reviewId}
                          className="p-2 rounded-xs bg-red-50/60 border border-red-200 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="font-mono font-semibold truncate">
                              {c.receiptNo} · {c.enteredMasked || '—'}
                            </div>
                            <div className="text-[11px] text-light-on-surface-variant truncate">
                              {c.enteredName || '—'} · {c.conflictReason}
                            </div>
                          </div>
                          <span className="font-mono shrink-0">{formatInr(c.amount)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {needsAttention.unmatchedWalkinOverdue.length > 0 && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-amber-900">
                        Unmatched Walk-in Receipts (&gt;{needsAttention.thresholds.unmatchedWalkinMaxDays}d)
                      </span>
                      <button
                        type="button"
                        onClick={() => navigate('exam-fees')}
                        className="text-light-primary hover:underline font-label cursor-pointer"
                      >
                        Resolve →
                      </button>
                    </div>
                    <div className="space-y-1 max-h-36 overflow-y-auto">
                      {needsAttention.unmatchedWalkinOverdue.slice(0, 8).map((w) => (
                        <div
                          key={w.examFeeId}
                          className="p-2 rounded-xs bg-amber-50/60 border border-amber-200 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="font-mono font-semibold truncate">
                              {w.receiptNo} · {w.enteredMasked || '—'}
                            </div>
                            <div className="text-[11px] text-light-on-surface-variant truncate">
                              {w.enteredName || '—'} · {w.daysOld}d waiting
                            </div>
                          </div>
                          <span className="font-mono shrink-0">{formatInr(w.amount)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {needsAttention.invalidChecksumNoCandidate.length > 0 && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-amber-900">
                        Invalid Aadhaar Checksum &amp; No Match (
                        {needsAttention.counts.invalidChecksumNoCandidate})
                      </span>
                      <button
                        type="button"
                        onClick={() => navigate('exam-fees')}
                        className="text-light-primary hover:underline font-label cursor-pointer"
                      >
                        Check Queue →
                      </button>
                    </div>
                    <div className="space-y-1 max-h-36 overflow-y-auto">
                      {needsAttention.invalidChecksumNoCandidate.slice(0, 8).map((item) => (
                        <div
                          key={item.examFeeId}
                          className="p-2 rounded-xs bg-light-surface-container-low border border-light-outline-variant flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="font-mono font-semibold truncate">
                              {item.receiptNo} · {item.enteredMasked || '—'}
                            </div>
                            <div className="text-[11px] text-light-on-surface-variant truncate">
                              {item.enteredName || '—'} · {formatIsoDate(item.receiptDate)}
                            </div>
                          </div>
                          <span className="font-mono shrink-0">{formatInr(item.amount)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {needsAttention.overpaidOrUnallocatedReceipts &&
                  needsAttention.overpaidOrUnallocatedReceipts.length > 0 && (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-amber-900">
                          Overpaid or unallocated receipt (
                          {needsAttention.counts.overpaidOrUnallocatedReceipts})
                        </span>
                        <button
                          type="button"
                          onClick={() => navigate('exam-fees')}
                          className="text-light-primary hover:underline font-label cursor-pointer"
                        >
                          View in Exam Fees →
                        </button>
                      </div>
                      <div className="space-y-1 max-h-36 overflow-y-auto">
                        {needsAttention.overpaidOrUnallocatedReceipts.slice(0, 8).map((item) => (
                          <div
                            key={item.examFeeId}
                            className="p-2 rounded-xs bg-amber-50/60 border border-amber-200 flex items-center justify-between gap-2"
                          >
                            <div className="min-w-0">
                              <div className="font-mono font-semibold truncate">
                                {item.receiptNo} · {item.rollNo || 'Pending Reg No'}
                              </div>
                              <div className="text-[11px] text-light-on-surface-variant truncate">
                                {item.studentName || '—'} · {item.reason}
                              </div>
                            </div>
                            <span className="font-mono shrink-0 text-amber-900">
                              +{formatInr(item.unallocatedAmount)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
              </div>

              <div className="p-3.5 space-y-3 text-xs">
                {needsAttention.pendingRegNoOverdue.length > 0 && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-amber-900">
                        Pending Register No (&gt;{needsAttention.thresholds.pendingRegNoMaxDays}d):{' '}
                        {needsAttention.counts.pendingRegNoOverdue}
                      </span>
                      <button
                        type="button"
                        onClick={() => navigate('upload', { query: { tab: 'reg-no-mapping' } })}
                        className="text-light-primary hover:underline font-label cursor-pointer"
                      >
                        Map Register Nos →
                      </button>
                    </div>
                    <div className="space-y-1 max-h-36 overflow-y-auto">
                      {needsAttention.pendingRegNoOverdue.slice(0, 8).map((st) => (
                        <button
                          key={st.studentId}
                          type="button"
                          onClick={() =>
                            navigate('student-details', { studentId: st.studentId })
                          }
                          className="w-full text-left p-2 rounded-xs bg-amber-50/50 border border-amber-200 hover:border-light-primary flex items-center justify-between gap-2 cursor-pointer"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold truncate">{st.fullName}</div>
                            <div className="text-[11px] text-light-on-surface-variant truncate">
                              {st.admissionNo || 'No Adm No'} · {st.course} ({st.batch})
                            </div>
                          </div>
                          <span className="font-mono text-amber-900 shrink-0">
                            {st.daysPending}d
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {needsAttention.duplicateRegNos.length > 0 && (
                  <div className="space-y-1">
                    <span className="font-semibold text-red-900 block">
                      Duplicate Register Numbers ({needsAttention.counts.duplicateRegNos})
                    </span>
                    <div className="space-y-1 max-h-36 overflow-y-auto">
                      {needsAttention.duplicateRegNos.slice(0, 6).map((dup) => (
                        <div
                          key={dup.regNo}
                          className="p-2 rounded-xs bg-red-50/60 border border-red-200"
                        >
                          <div className="font-mono font-semibold text-red-900">
                            Reg No: {dup.regNo} ({dup.students.length} records)
                          </div>
                          <div className="text-[11px] text-light-on-surface-variant">
                            {dup.students.map((s) => `${s.fullName} (${s.batch})`).join(' · ')}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {needsAttention.mappingConflicts.length > 0 && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-amber-900">
                        Register Mapping Batches With Unresolved Rows (
                        {needsAttention.counts.mappingConflicts})
                      </span>
                      <button
                        type="button"
                        onClick={() => navigate('upload', { query: { tab: 'reg-no-mapping' } })}
                        className="text-light-primary hover:underline font-label cursor-pointer"
                      >
                        Open Mapping →
                      </button>
                    </div>
                    <div className="space-y-1 max-h-36 overflow-y-auto">
                      {needsAttention.mappingConflicts.slice(0, 6).map((mc) => (
                        <div
                          key={mc.batchId}
                          className="p-2 rounded-xs bg-light-surface-container-low border border-light-outline-variant flex items-center justify-between gap-2"
                        >
                          <span className="truncate font-medium">{mc.fileName}</span>
                          <span className="font-mono shrink-0 text-amber-900">
                            {mc.unresolvedCount} unresolved
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Shared Automation Switches & Configurable Walk-In Thresholds */}
      <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-4 space-y-4">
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
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                disabled={!canEdit}
                checked={prefs.autoIssueAckWhenPaid !== false}
                onChange={() => void handleTogglePref('autoIssueAckWhenPaid')}
              />
              <span>
                Auto-issue combined acknowledgement when fully paid
                {prefs.autoIssueAckEnabledSince && prefs.autoIssueAckWhenPaid !== false
                  ? ` (since ${formatDateTimeShort(prefs.autoIssueAckEnabledSince)})`
                  : ''}
              </span>
            </label>
          </div>
        </div>

        <form
          onSubmit={(e) => void handleSaveThresholds(e)}
          className="pt-3 border-t border-light-outline-variant/60 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end text-xs"
        >
          <label className="flex flex-col gap-1">
            <span className="font-label text-label-sm text-light-on-surface-variant">
              Walk-in Exact Name Min
            </span>
            <input
              type="number"
              min={0.3}
              max={0.99}
              step={0.05}
              disabled={!canEdit}
              value={thresholdDraft.walkinExactNameThreshold}
              onChange={(e) =>
                setThresholdDraft((prev) => ({
                  ...prev,
                  walkinExactNameThreshold: Number(e.target.value),
                }))
              }
              className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-mono tabular-nums"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-label text-label-sm text-light-on-surface-variant">
              Walk-in Review Min (below = Conflict)
            </span>
            <input
              type="number"
              min={0.2}
              max={0.95}
              step={0.05}
              disabled={!canEdit}
              value={thresholdDraft.walkinConflictNameThreshold}
              onChange={(e) =>
                setThresholdDraft((prev) => ({
                  ...prev,
                  walkinConflictNameThreshold: Number(e.target.value),
                }))
              }
              className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-mono tabular-nums"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-label text-label-sm text-light-on-surface-variant">
              Walk-in 1-Digit Typo Name Min
            </span>
            <input
              type="number"
              min={0.5}
              max={0.99}
              step={0.05}
              disabled={!canEdit}
              value={thresholdDraft.walkinTypoNameThreshold}
              onChange={(e) =>
                setThresholdDraft((prev) => ({
                  ...prev,
                  walkinTypoNameThreshold: Number(e.target.value),
                }))
              }
              className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-mono tabular-nums"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-label text-label-sm text-light-on-surface-variant">
              Pending Reg No Alert (days)
            </span>
            <input
              type="number"
              min={1}
              max={365}
              step={1}
              disabled={!canEdit}
              value={thresholdDraft.pendingRegNoMaxDays}
              onChange={(e) =>
                setThresholdDraft((prev) => ({
                  ...prev,
                  pendingRegNoMaxDays: Number(e.target.value),
                }))
              }
              className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-mono tabular-nums"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-label text-label-sm text-light-on-surface-variant">
              Unmatched Walk-in Alert (days)
            </span>
            <input
              type="number"
              min={1}
              max={90}
              step={1}
              disabled={!canEdit}
              value={thresholdDraft.unmatchedWalkinMaxDays}
              onChange={(e) =>
                setThresholdDraft((prev) => ({
                  ...prev,
                  unmatchedWalkinMaxDays: Number(e.target.value),
                }))
              }
              className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-mono tabular-nums"
            />
          </label>
          {canEdit && (
            <button
              type="submit"
              disabled={savingThresholds}
              className="px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer disabled:opacity-50"
            >
              {savingThresholds ? 'Saving…' : 'Save Thresholds'}
            </button>
          )}
        </form>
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
