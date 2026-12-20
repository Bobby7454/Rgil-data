import React, { useMemo, useState } from 'react';
import { useRecords } from '../context/RecordsContext';
import type { BatchSemesterProgressRecord } from '../types/academic';

export const BatchSemesterMapPanel: React.FC = () => {
  const {
    batchSemesterProgress,
    hasPermission,
    updateBatchSemesterProgress,
    confirmAllBatchSemesters,
    refreshBatchSemesterProgress,
    showToast,
  } = useRecords();

  const canEdit = hasPermission('canEdit');

  const [editingRow, setEditingRow] = useState<BatchSemesterProgressRecord | null>(null);
  const [draftSem, setDraftSem] = useState<number>(1);
  const [draftAdditional, setDraftAdditional] = useState<number[]>([]);
  const [draftReason, setDraftReason] = useState<string>('');
  const [savingId, setSavingId] = useState<string | null>(null);
  const [confirmingAll, setConfirmingAll] = useState(false);
  const [historyRow, setHistoryRow] = useState<BatchSemesterProgressRecord | null>(null);
  const [progFilter, setProgFilter] = useState<'ALL' | 'BALLB' | 'LLB'>('ALL');

  const unconfirmedCount = useMemo(
    () => batchSemesterProgress.filter((b) => !b.confirmed && b.currentSemester > 0).length,
    [batchSemesterProgress],
  );

  const grouped = useMemo(() => {
    const groups: Array<{
      courseKey: 'BALLB' | 'LLB';
      programme: string;
      rows: BatchSemesterProgressRecord[];
    }> = [];
    for (const ck of ['BALLB', 'LLB'] as const) {
      if (progFilter !== 'ALL' && progFilter !== ck) continue;
      const rows = batchSemesterProgress
        .filter((b) => b.courseKey === ck)
        .sort((a, b) => b.batch.localeCompare(a.batch));
      if (rows.length > 0) {
        groups.push({
          courseKey: ck,
          programme: ck === 'BALLB' ? 'B.A. LL.B. (5-Year)' : 'LL.B. (3-Year)',
          rows,
        });
      }
    }
    return groups;
  }, [batchSemesterProgress, progFilter]);

  const openEditModal = (row: BatchSemesterProgressRecord) => {
    setEditingRow(row);
    setDraftSem(row.currentSemester);
    setDraftAdditional(row.additionalSemesters || []);
    setDraftReason('');
  };

  const toggleAdditional = (sem: number) => {
    if (sem === draftSem) return;
    setDraftAdditional((prev) =>
      prev.includes(sem) ? prev.filter((x) => x !== sem) : [...prev, sem].sort((a, b) => a - b),
    );
  };

  const handleConfirmSingle = async (row: BatchSemesterProgressRecord) => {
    setSavingId(row.id);
    try {
      await updateBatchSemesterProgress(row.id, {
        currentSemester: row.currentSemester,
        additionalSemesters: row.additionalSemesters,
        confirmed: true,
        reason: `Confirmed seeded Semester ${row.currentSemester === 0 ? 'Completed' : row.currentSemester}`,
      });
    } finally {
      setSavingId(null);
    }
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRow) return;
    setSavingId(editingRow.id);
    try {
      await updateBatchSemesterProgress(editingRow.id, {
        currentSemester: draftSem,
        additionalSemesters: draftAdditional.filter((s) => s !== draftSem),
        confirmed: true,
        reason: draftReason.trim() || 'Updated batch current semester',
      });
      setEditingRow(null);
    } finally {
      setSavingId(null);
    }
  };

  const handleConfirmAll = async () => {
    setConfirmingAll(true);
    try {
      await confirmAllBatchSemesters('Bulk confirmed initial batch semester map');
    } finally {
      setConfirmingAll(false);
    }
  };

  const handleRefresh = async () => {
    try {
      await refreshBatchSemesterProgress();
      showToast('Batch semester map refreshed.');
    } catch {
      // handled in context
    }
  };

  return (
    <div className="flex flex-col gap-gutter-md">
      {/* Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-gutter-sm px-4 py-3 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant">
        <div>
          <h2 className="font-title text-title-sm text-light-primary">
            Batch Semester Map (Authoritative Regular Semester Mapping)
          </h2>
          <p className="font-body text-body-sm text-light-on-surface-variant">
            Every batch progresses on its own real-world timeline. Regular candidate lists use this exact mapping instead of academic-year formulas.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-gutter-xs">
          <div className="inline-flex rounded-sm border border-light-outline-variant bg-light-surface-container-low p-0.5">
            {(['ALL', 'BALLB', 'LLB'] as const).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => setProgFilter(k)}
                className={`px-2.5 py-1 rounded-xs font-label text-label-sm cursor-pointer ${
                  progFilter === k
                    ? 'bg-light-primary text-light-on-primary'
                    : 'text-light-on-surface-variant hover:text-light-on-surface'
                }`}
              >
                {k === 'ALL' ? 'All' : k === 'BALLB' ? 'B.A. LL.B.' : 'LL.B.'}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => void handleRefresh()}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-label text-label-md text-light-primary hover:bg-light-surface-container-low cursor-pointer"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              refresh
            </span>
            <span>Sync Batches</span>
          </button>

          {canEdit && unconfirmedCount > 0 && (
            <button
              type="button"
              disabled={confirmingAll}
              onClick={() => void handleConfirmAll()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-sm bg-emerald-700 text-white font-label text-label-md cursor-pointer disabled:opacity-60"
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                check_circle
              </span>
              <span>
                {confirmingAll ? 'Confirming...' : `Confirm All (${unconfirmedCount})`}
              </span>
            </button>
          )}
        </div>
      </div>

      {unconfirmedCount > 0 && (
        <div className="px-4 py-3 rounded-sm bg-amber-50 border border-amber-300 flex flex-wrap items-center justify-between gap-2">
          <div className="font-body text-body-sm text-amber-950">
            <strong>Initial Auto-Seed Notice:</strong> {unconfirmedCount} active batch(es) were auto-seeded as{' '}
            <em>highest stored result semester + 1</em>. Review and confirm or edit each batch below before opening a notification.
          </div>
        </div>
      )}

      {grouped.length === 0 ? (
        <div className="p-8 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-center font-body text-body-md text-light-on-surface-variant">
          No active student batches found yet. Import or sync student records first.
        </div>
      ) : (
        grouped.map((group) => (
          <section
            key={group.courseKey}
            className="rounded-sm bg-light-surface-container-lowest border border-light-outline-variant overflow-hidden"
          >
            <div className="px-4 py-2.5 bg-light-primary text-light-on-primary flex items-center justify-between">
              <span className="font-title text-title-sm">{group.programme}</span>
              <span className="font-label text-label-sm tabular-nums">
                {group.rows.length} batch{group.rows.length === 1 ? '' : 'es'}
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead className="bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant uppercase">
                  <tr>
                    <th className="px-4 py-2.5">Batch</th>
                    <th className="px-4 py-2.5">Active Students</th>
                    <th className="px-4 py-2.5">Highest Result Sem</th>
                    <th className="px-4 py-2.5">Mapped Regular Semester(s)</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5">Last Updated</th>
                    <th className="px-4 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                  {group.rows.map((row) => (
                    <tr key={row.id} className="hover:bg-light-surface-container-low/50">
                      <td className="px-4 py-2.5 font-label text-label-md text-light-primary whitespace-nowrap">
                        {row.batch}
                      </td>
                      <td className="px-4 py-2.5 tabular-nums">{row.studentCount}</td>
                      <td className="px-4 py-2.5 tabular-nums text-light-on-surface-variant">
                        {row.highestResultSemester > 0
                          ? `Sem ${row.highestResultSemester}`
                          : 'No results yet'}
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`px-2.5 py-0.5 rounded-xs border font-label text-label-sm tabular-nums ${
                              row.currentSemester === 0
                                ? 'bg-slate-100 text-slate-700 border-slate-300'
                                : 'bg-light-primary text-light-on-primary border-light-primary'
                            }`}
                          >
                            {row.currentSemester === 0
                              ? 'Completed (Alumni)'
                              : `Semester ${row.currentSemester}`}
                          </span>
                          {row.additionalSemesters.map((s) => (
                            <span
                              key={s}
                              className="px-2 py-0.5 rounded-xs bg-light-tertiary-container text-light-on-tertiary-container border border-light-tertiary/50 font-label text-label-sm tabular-nums"
                            >
                              + Sem {s}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        {row.confirmed ? (
                          <span className="px-2 py-0.5 rounded-xs bg-emerald-50 text-emerald-800 border border-emerald-300 font-label text-label-sm">
                            Confirmed
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded-xs bg-amber-50 text-amber-900 border border-amber-300 font-label text-label-sm">
                            Auto-Seeded (Review)
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-light-on-surface-variant whitespace-nowrap">
                        <div>{row.updatedBy || 'system'}</div>
                        <div className="text-label-sm">
                          {row.updatedAt ? new Date(row.updatedAt).toLocaleDateString('en-IN') : '—'}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {canEdit && !row.confirmed && (
                            <button
                              type="button"
                              disabled={savingId === row.id}
                              onClick={() => void handleConfirmSingle(row)}
                              className="px-2.5 py-1 rounded-xs bg-emerald-700 text-white font-label text-label-sm cursor-pointer disabled:opacity-60"
                            >
                              Confirm
                            </button>
                          )}
                          {canEdit && (
                            <button
                              type="button"
                              onClick={() => openEditModal(row)}
                              className="px-2.5 py-1 rounded-xs border border-light-outline-variant bg-white text-light-primary font-label text-label-sm hover:bg-light-surface-container-low cursor-pointer"
                            >
                              Edit
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setHistoryRow(row)}
                            className="px-2.5 py-1 rounded-xs border border-light-outline-variant bg-white text-light-on-surface-variant font-label text-label-sm hover:bg-light-surface-container-low cursor-pointer"
                          >
                            History ({row.history.length})
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ))
      )}

      {/* Edit Batch Semester Modal */}
      {editingRow && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSaveEdit}
            className="w-full max-w-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-4"
          >
            <div className="flex items-center justify-between border-b border-light-outline-variant pb-3">
              <div>
                <h3 className="font-title text-title-md text-light-primary">
                  Edit Batch Semester Mapping
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  {editingRow.programme} · Batch {editingRow.batch} ({editingRow.studentCount} active students)
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingRow(null)}
                className="cursor-pointer"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md text-light-on-surface">
                Primary Current Semester *
              </span>
              <select
                value={draftSem}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  setDraftSem(val);
                  setDraftAdditional((prev) => prev.filter((s) => s !== val));
                }}
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
              >
                <option value={0}>0 — Completed Alumni (No current Regular semester)</option>
                {Array.from(
                  { length: editingRow.courseKey === 'BALLB' ? 10 : 6 },
                  (_, i) => i + 1,
                ).map((s) => (
                  <option key={s} value={s}>
                    Semester {s}
                  </option>
                ))}
              </select>
            </label>

            <div className="flex flex-col gap-1.5 p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant">
              <span className="font-label text-label-sm text-light-primary">
                Optional Extra Regular Semesters (multi-semester mapping for COVID-shifted batches)
              </span>
              <div className="flex flex-wrap gap-1.5">
                {Array.from(
                  { length: editingRow.courseKey === 'BALLB' ? 10 : 6 },
                  (_, i) => i + 1,
                ).map((s) => (
                  <button
                    key={s}
                    type="button"
                    disabled={s === draftSem}
                    onClick={() => toggleAdditional(s)}
                    className={`px-2.5 py-1 rounded-xs border font-label text-label-sm cursor-pointer disabled:opacity-40 ${
                      draftAdditional.includes(s)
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
              <span className="font-label text-label-md text-light-on-surface">
                Reason / Note
              </span>
              <input
                type="text"
                value={draftReason}
                onChange={(e) => setDraftReason(e.target.value)}
                placeholder="e.g. Verified college academic calendar / dual-sem exam"
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
              />
            </label>

            <div className="flex justify-end gap-2 pt-2 border-t border-light-outline-variant">
              <button
                type="button"
                onClick={() => setEditingRow(null)}
                className="px-4 py-2 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingId === editingRow.id}
                className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-60"
              >
                {savingId === editingRow.id ? 'Saving...' : 'Confirm & Save'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* History Drawer Modal */}
      {historyRow && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-xl max-h-[85vh] overflow-y-auto rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3">
            <div className="flex items-center justify-between border-b border-light-outline-variant pb-3">
              <div>
                <h3 className="font-title text-title-md text-light-primary">
                  Semester Progression History
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  {historyRow.programme} · Batch {historyRow.batch}
                </p>
              </div>
              <button type="button" onClick={() => setHistoryRow(null)} className="cursor-pointer">
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            {historyRow.history.length === 0 ? (
              <p className="font-body text-body-sm text-light-on-surface-variant">
                No changes recorded yet.
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {historyRow.history.map((h, i) => (
                  <div
                    key={i}
                    className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-1"
                  >
                    <div className="flex items-center justify-between font-label text-label-sm">
                      <span className="uppercase px-2 py-0.5 rounded-xs bg-light-primary text-light-on-primary">
                        {h.action}
                      </span>
                      <span className="text-light-on-surface-variant tabular-nums">
                        {new Date(h.updatedAt).toLocaleString('en-IN')} · {h.updatedBy}
                      </span>
                    </div>
                    <div className="font-label text-label-md text-light-on-surface">
                      {h.previousSemester === 0 ? 'Initial' : `Sem ${h.previousSemester}`} →{' '}
                      {h.nextSemester === 0 ? 'Completed (0)' : `Sem ${h.nextSemester}`}
                      {h.nextAdditional && h.nextAdditional.length > 0
                        ? ` (+ Sem ${h.nextAdditional.join(', ')})`
                        : ''}
                    </div>
                    <div className="font-body text-body-sm text-light-on-surface-variant">
                      {h.reason}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
