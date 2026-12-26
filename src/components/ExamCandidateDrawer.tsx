import React, { useEffect, useState } from 'react';
import type {
  CandidatePaymentExplanationPayload,
  CombinedExamCandidate,
  ExamCandidateItem,
  ExamNotificationRecord,
} from '../types/academic';

interface ExamCandidateDrawerProps {
  open: boolean;
  notification: ExamNotificationRecord | null;
  candidate: CombinedExamCandidate | null;
  activeItem: ExamCandidateItem | null;
  activeTab: 'details' | 'why';
  onChangeTab: (tab: 'details' | 'why') => void;
  onClose: () => void;
  onStepCandidate: (direction: -1 | 1) => void;
  canPrev: boolean;
  canNext: boolean;
  positionLabel: string;
  canAddOrEdit: boolean;
  issuingAck: boolean;
  suppressKeyboard?: boolean;
  onIssueAck: (cand: CombinedExamCandidate) => void;
  onIssuePartialAck: (cand: CombinedExamCandidate) => void;
  onReissueAck?: (cand: CombinedExamCandidate, voidedAckId: string) => void;
  onOpenAckModal: (ackId: string) => void;
  onOpenProfile: (studentId: string) => void;
  fetchWhy: (notificationId: string, studentId: string) => Promise<CandidatePaymentExplanationPayload>;
}

function formatInr(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) return '—';
  const num = Number(amount);
  return `₹${num.toLocaleString('en-IN', {
    minimumFractionDigits: num % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function statusPillClass(status: string): string {
  if (status === 'Paid' || status === 'Acknowledged') {
    return 'bg-emerald-50 text-emerald-800 border-emerald-300';
  }
  if (status === 'Partially Paid') {
    return 'bg-amber-50 text-amber-900 border-amber-300';
  }
  return 'bg-light-surface-container-low text-light-on-surface border-light-outline-variant';
}

export const ExamCandidateDrawer: React.FC<ExamCandidateDrawerProps> = ({
  open,
  notification,
  candidate,
  activeItem,
  activeTab,
  onChangeTab,
  onClose,
  onStepCandidate,
  canPrev,
  canNext,
  positionLabel,
  canAddOrEdit,
  issuingAck,
  suppressKeyboard = false,
  onIssueAck,
  onIssuePartialAck,
  onReissueAck,
  onOpenAckModal,
  onOpenProfile,
  fetchWhy,
}) => {
  const [whyLoading, setWhyLoading] = useState(false);
  const [whyError, setWhyError] = useState<string | null>(null);
  const [whyData, setWhyData] = useState<CandidatePaymentExplanationPayload | null>(null);

  const notificationId = notification?.id || '';
  const studentId = candidate?.studentId || activeItem?.studentId || '';

  useEffect(() => {
    if (!open || !notificationId || !studentId) {
      setWhyData(null);
      setWhyError(null);
      return;
    }
    let cancelled = false;
    setWhyLoading(true);
    setWhyError(null);
    void fetchWhy(notificationId, studentId)
      .then((res) => {
        if (!cancelled) setWhyData(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setWhyError(err instanceof Error ? err.message : 'Unable to load receipt explanation.');
        }
      })
      .finally(() => {
        if (!cancelled) setWhyLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, notificationId, studentId, fetchWhy]);

  // ArrowUp / ArrowDown navigation through the visible candidate list
  useEffect(() => {
    if (!open || suppressKeyboard) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'ArrowUp') {
        if (canPrev) {
          e.preventDefault();
          onStepCandidate(-1);
        }
      } else if (e.key === 'ArrowDown') {
        if (canNext) {
          e.preventDefault();
          onStepCandidate(1);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, suppressKeyboard, canPrev, canNext, onStepCandidate]);

  if (!open || (!candidate && !activeItem)) return null;

  const displayName = candidate?.fullName || activeItem?.fullName || '';
  const regNo = candidate?.regNo || activeItem?.regNo || '';
  const course = candidate?.course || activeItem?.course || '';
  const batch = candidate?.batch || activeItem?.batch || '';
  const studentStatus = candidate?.studentStatus || activeItem?.studentStatus || '';
  const overallStatus = candidate?.overallStatus || activeItem?.registrationStatus || 'Not Paid';
  const feeDue = candidate ? candidate.feeDue : (activeItem?.feeDue ?? 0);
  const feePaid = candidate ? candidate.feePaid : (activeItem?.feePaid ?? 0);
  const balance = candidate ? candidate.balance : Math.max(0, feeDue - feePaid);

  const regularComps = candidate?.regularComponents?.length
    ? candidate.regularComponents
    : candidate?.regularComponent
      ? [candidate.regularComponent]
      : [];
  const suppComps = candidate?.supplementaryComponents || [];

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-black/40"
      role="dialog"
      aria-modal="true"
      aria-label={`Candidate details for ${displayName}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="relative h-full w-full max-w-xl bg-light-surface-container-lowest border-l-2 border-light-primary flex flex-col shadow-xl">
        {/* Top Navy Header */}
        <div className="px-5 py-4 bg-light-primary text-light-on-primary border-b border-light-primary flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-title text-title-md truncate">{displayName}</h2>
              <span
                className={`px-2 py-0.5 rounded-xs border font-label text-label-sm ${statusPillClass(
                  overallStatus,
                )}`}
              >
                {overallStatus}
              </span>
            </div>
            <div className="mt-1 font-mono text-label-sm opacity-90 flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>{regNo || 'Register No pending'}</span>
              <span>·</span>
              <span>{course}</span>
              <span>·</span>
              <span>Batch {batch}</span>
              <span>·</span>
              <span>{studentStatus}</span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <div className="inline-flex items-center rounded-xs border border-white/25 bg-white/10">
              <button
                type="button"
                disabled={!canPrev}
                onClick={() => onStepCandidate(-1)}
                title="Previous student (Arrow Up)"
                aria-label="Previous student"
                className="p-1 text-white hover:bg-white/15 disabled:opacity-40 cursor-pointer disabled:cursor-default"
              >
                <span className="material-symbols-outlined text-[18px]">keyboard_arrow_up</span>
              </button>
              {positionLabel && (
                <span className="px-1.5 font-mono text-[11px] tabular-nums opacity-90">
                  {positionLabel}
                </span>
              )}
              <button
                type="button"
                disabled={!canNext}
                onClick={() => onStepCandidate(1)}
                title="Next student (Arrow Down)"
                aria-label="Next student"
                className="p-1 text-white hover:bg-white/15 disabled:opacity-40 cursor-pointer disabled:cursor-default"
              >
                <span className="material-symbols-outlined text-[18px]">keyboard_arrow_down</span>
              </button>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close drawer"
              title="Close (Esc)"
              className="p-1 rounded-xs text-white/90 hover:text-white hover:bg-white/15 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[20px]">close</span>
            </button>
          </div>
        </div>

        {/* Two-tab Strip */}
        <div className="px-5 pt-2.5 border-b border-light-outline-variant bg-light-surface-container-low flex items-center justify-between gap-2">
          <div className="flex items-center gap-1" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'details'}
              onClick={() => onChangeTab('details')}
              className={`px-3.5 py-2 font-label text-label-md border-b-2 cursor-pointer transition-colors ${
                activeTab === 'details'
                  ? 'border-light-primary text-light-primary bg-white rounded-t-xs'
                  : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
              }`}
            >
              Details
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'why'}
              onClick={() => onChangeTab('why')}
              className={`px-3.5 py-2 font-label text-label-md border-b-2 cursor-pointer transition-colors ${
                activeTab === 'why'
                  ? 'border-light-primary text-light-primary bg-white rounded-t-xs'
                  : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
              }`}
            >
              Why this status?
            </button>
          </div>
          <button
            type="button"
            onClick={() => onOpenProfile(studentId)}
            className="mb-1 px-2.5 py-1 rounded-xs border border-light-outline-variant bg-white font-label text-label-sm text-light-primary hover:bg-light-surface-container-low cursor-pointer"
          >
            Open Full Profile
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 flex flex-col gap-4">
          {activeTab === 'details' ? (
            <>
              {/* Fee Summary KPIs */}
              <div className="grid grid-cols-3 gap-2.5">
                <div className="p-3 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                  <div className="font-label text-label-sm text-light-on-surface-variant">
                    Fee Due
                  </div>
                  <div className="font-title text-title-md text-light-primary tabular-nums mt-0.5">
                    {formatInr(feeDue)}
                  </div>
                </div>
                <div className="p-3 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                  <div className="font-label text-label-sm text-light-on-surface-variant">
                    Allocated Paid
                  </div>
                  <div className="font-title text-title-md text-emerald-800 tabular-nums mt-0.5">
                    {formatInr(feePaid)}
                  </div>
                </div>
                <div className="p-3 rounded-xs bg-light-surface-container-low border border-light-outline-variant">
                  <div className="font-label text-label-sm text-light-on-surface-variant">
                    Balance
                  </div>
                  <div
                    className={`font-title text-title-md tabular-nums mt-0.5 ${
                      balance > 0 ? 'text-amber-900' : 'text-emerald-800'
                    }`}
                  >
                    {formatInr(balance)}
                  </div>
                </div>
              </div>

              {/* Alerts */}
              {candidate?.hasAckConflict && (
                <div
                  role="alert"
                  className="p-3 rounded-xs bg-red-50 border border-red-300 text-red-950 font-body text-body-sm"
                >
                  <strong className="font-label block">
                    Issued acknowledgement affected by payment cleanup
                  </strong>
                  <span>
                    {candidate.ackConflictReason ||
                      'An Issued acknowledgement currently blocks unlinking out-of-window receipt(s). Review and Void/Reissue if correction is required.'}
                  </span>
                </div>
              )}

              {candidate?.hasVoidedAckMissingPayment && candidate.voidedAcknowledgement && (
                <div
                  role="alert"
                  className="p-3 rounded-xs bg-red-50 border border-red-400 text-red-950 font-body text-body-sm"
                >
                  <strong className="font-label block">
                    Acknowledgement voided - payment missing ({candidate.voidedAcknowledgement.acknowledgementNo})
                  </strong>
                  <span>
                    {candidate.voidedAcknowledgement.voidReason
                      ? `Void reason: ${candidate.voidedAcknowledgement.voidReason}. `
                      : ''}
                    Collect a valid receipt or sync from the fee counter before reissuing.
                  </span>
                </div>
              )}

              {(candidate?.unallocatedSurplusAmount ?? 0) > 0 && (
                <div className="p-3 rounded-xs bg-amber-50 border border-amber-300 text-amber-950 font-body text-body-sm">
                  <strong className="font-label">Unallocated / Overpaid:</strong>{' '}
                  {formatInr(candidate?.unallocatedSurplusAmount)} in-window receipt balance exceeds allocated due.
                </div>
              )}

              {candidate?.pendingBadge && (
                <div className="p-2.5 rounded-xs bg-amber-50 border border-amber-300 text-amber-900 font-label text-label-sm">
                  Component Status: {candidate.pendingBadge}
                </div>
              )}

              {/* Acknowledgement Status & Actions */}
              <div className="p-3.5 rounded-xs border border-light-outline-variant bg-white flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-label text-label-sm text-light-on-surface-variant">
                    Acknowledgement Status
                  </div>
                  {candidate?.acknowledgement ? (
                    <div className="font-body text-body-sm text-light-primary mt-0.5">
                      <span className="font-mono font-label">
                        {candidate.acknowledgement.acknowledgementNo}
                      </span>{' '}
                      · {candidate.acknowledgement.status}
                      {candidate.acknowledgement.isPartial ? ' (Partial)' : ''}
                      {candidate.acknowledgement.replacesAckNo
                        ? ` · Replaces ${candidate.acknowledgement.replacesAckNo}`
                        : ''}
                    </div>
                  ) : candidate?.voidedAcknowledgement ? (
                    <div className="font-body text-body-sm text-red-900 mt-0.5">
                      Voided:{' '}
                      <span className="font-mono font-label">
                        {candidate.voidedAcknowledgement.acknowledgementNo}
                      </span>
                      {candidate.voidedAcknowledgement.voidReason
                        ? ` — ${candidate.voidedAcknowledgement.voidReason}`
                        : ''}
                    </div>
                  ) : (
                    <div className="font-body text-body-sm text-light-on-surface-variant mt-0.5">
                      No acknowledgement issued yet.
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {candidate?.acknowledgement ? (
                    <button
                      type="button"
                      onClick={() => onOpenAckModal(candidate.acknowledgement!.id)}
                      className="px-3 py-1.5 rounded-xs bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer"
                    >
                      View Acknowledgement
                    </button>
                  ) : (
                    <>
                      {candidate?.voidedAcknowledgement && (
                        <button
                          type="button"
                          onClick={() => onOpenAckModal(candidate.voidedAcknowledgement!.id)}
                          className="px-2.5 py-1.5 rounded-xs border border-red-300 bg-red-50 text-red-900 font-label text-label-sm cursor-pointer"
                        >
                          View Voided
                        </button>
                      )}
                      {canAddOrEdit &&
                        candidate &&
                        (candidate.overallStatus === 'Paid' ? (
                          candidate.voidedAcknowledgement && onReissueAck ? (
                            <button
                              type="button"
                              disabled={issuingAck}
                              onClick={() =>
                                onReissueAck(candidate, candidate.voidedAcknowledgement!.id)
                              }
                              className="px-3 py-1.5 rounded-xs bg-[#002147] text-[#c9a227] border border-[#c9a227] font-label text-label-sm cursor-pointer disabled:opacity-50"
                            >
                              {issuingAck ? 'Reissuing...' : 'Reissue Ack'}
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={issuingAck}
                              onClick={() => onIssueAck(candidate)}
                              className="px-3 py-1.5 rounded-xs bg-emerald-700 text-white font-label text-label-sm cursor-pointer disabled:opacity-50"
                            >
                              {issuingAck ? 'Issuing...' : 'Issue Ack'}
                            </button>
                          )
                        ) : (
                          <button
                            type="button"
                            onClick={() => onIssuePartialAck(candidate)}
                            className="px-3 py-1.5 rounded-xs bg-amber-100 text-amber-950 border border-amber-400 font-label text-label-sm cursor-pointer"
                          >
                            Issue Partial Ack
                          </button>
                        ))}
                    </>
                  )}
                </div>
              </div>

              {/* Regular Components */}
              {regularComps.length > 0 && (
                <section className="flex flex-col gap-2">
                  <h3 className="font-label text-label-md text-light-primary uppercase">
                    Regular Components ({regularComps.length})
                  </h3>
                  {regularComps.map((rc) => (
                    <div
                      key={rc.registrationId || `reg-${rc.semester}`}
                      className="p-3 rounded-xs border border-light-outline-variant bg-white flex flex-col gap-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-label text-label-md text-light-primary">
                          Semester {rc.semester} · Regular
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-xs border font-label text-label-sm ${statusPillClass(
                            rc.registrationStatus,
                          )}`}
                        >
                          {rc.registrationStatus}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 text-body-sm font-body text-light-on-surface-variant tabular-nums">
                        <span>
                          Due: <strong className="text-light-on-surface">{formatInr(rc.feeDue)}</strong> · Paid:{' '}
                          <strong className="text-emerald-800">{formatInr(rc.feePaid)}</strong>
                        </span>
                        {rc.receiptNos && rc.receiptNos.length > 0 && (
                          <span className="font-mono text-label-sm">
                            Receipts: {rc.receiptNos.join(', ')}
                          </span>
                        )}
                      </div>
                      {rc.papers.length > 0 && (
                        <ul className="divide-y divide-light-outline-variant/60 border-t border-light-outline-variant/60 pt-1.5 text-body-sm">
                          {rc.papers.map((p) => (
                            <li
                              key={`${p.semester}-${p.paperCode}`}
                              className="py-1 flex items-center justify-between gap-2"
                            >
                              <span>
                                <span className="font-mono text-label-sm text-light-primary mr-1.5">
                                  {p.paperCode}
                                </span>
                                {p.paperName}
                              </span>
                              {p.paperType === 'optional' && (
                                <span className="px-1.5 py-0.5 rounded-xs bg-light-primary/10 text-light-primary font-label text-[10px]">
                                  Optional
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </section>
              )}

              {/* Supplementary Components */}
              {suppComps.length > 0 && (
                <section className="flex flex-col gap-2">
                  <h3 className="font-label text-label-md text-light-primary uppercase">
                    Supplementary Components ({suppComps.length})
                  </h3>
                  {suppComps.map((sc) => {
                    const selectedCount = sc.selectedPaperCodes.length;
                    const ruleLabel = sc.breakdown?.appliedRule;
                    return (
                      <div
                        key={sc.registrationId || `supp-${sc.semester}`}
                        className="p-3 rounded-xs border border-light-outline-variant bg-white flex flex-col gap-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-label text-label-md text-light-primary">
                            Semester {sc.semester} · {selectedCount} selected paper
                            {selectedCount === 1 ? '' : 's'}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-xs border font-label text-label-sm ${statusPillClass(
                              sc.registrationStatus,
                            )}`}
                          >
                            {sc.registrationStatus}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 text-body-sm font-body text-light-on-surface-variant tabular-nums">
                          <span>
                            Due: <strong className="text-light-on-surface">{formatInr(sc.feeDue)}</strong> · Paid:{' '}
                            <strong className="text-emerald-800">{formatInr(sc.feePaid)}</strong>
                            {ruleLabel ? ` (${ruleLabel})` : ''}
                          </span>
                          {sc.receiptNos && sc.receiptNos.length > 0 && (
                            <span className="font-mono text-label-sm">
                              Receipts: {sc.receiptNos.join(', ')}
                            </span>
                          )}
                        </div>
                        {sc.papers.length > 0 && (
                          <ul className="divide-y divide-light-outline-variant/60 border-t border-light-outline-variant/60 pt-1.5 text-body-sm">
                            {sc.papers.map((p) => (
                              <li
                                key={`${p.semester}-${p.paperCode}`}
                                className={`py-1 flex items-center justify-between gap-2 ${
                                  p.selected === false ? 'opacity-60' : ''
                                }`}
                              >
                                <span>
                                  <span className="font-mono text-label-sm text-light-primary mr-1.5">
                                    {p.paperCode}
                                  </span>
                                  {p.paperName}
                                </span>
                                <span className="font-label text-[11px] text-light-on-surface-variant">
                                  {p.selected === false ? 'Excluded' : 'Included'}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    );
                  })}
                </section>
              )}
            </>
          ) : (
            /* Why this status? Tab */
            <div className="flex flex-col gap-3">
              {/* Payment Window Box */}
              <div className="p-3.5 rounded-xs border border-light-outline-variant bg-light-surface-container-low flex flex-col gap-1.5">
                <div className="font-label text-label-sm text-light-primary uppercase">
                  Notification Payment Window
                </div>
                {whyData ? (
                  whyData.isWindowConfigured ? (
                    <div className="font-body text-body-sm text-light-on-surface">
                      Active matching window:{' '}
                      <strong className="font-mono">
                        {whyData.applyFrom} → {whyData.windowEndDate}
                      </strong>
                    </div>
                  ) : (
                    <div className="font-body text-body-sm text-amber-950 bg-amber-50 border border-amber-300 px-2.5 py-1.5 rounded-xs">
                      <strong>Set Apply From to enable payment matching.</strong> Automatic matching is disabled while Apply From is empty.
                    </div>
                  )
                ) : notification?.paymentWindow?.isConfigured ? (
                  <div className="font-body text-body-sm text-light-on-surface">
                    Active matching window:{' '}
                    <strong className="font-mono">
                      {notification.paymentWindow.applyFrom} → {notification.paymentWindow.endDate}
                    </strong>
                  </div>
                ) : (
                  <div className="font-body text-body-sm text-amber-950">
                    Set Apply From to enable payment matching.
                  </div>
                )}

                {whyData && (
                  <div className="mt-1 pt-2 border-t border-light-outline-variant/60 flex flex-wrap gap-4 font-label text-label-sm tabular-nums">
                    <span>Total Due: {formatInr(whyData.totalDue)}</span>
                    <span className="text-emerald-800">
                      Allocated: {formatInr(whyData.totalAllocated)}
                    </span>
                    {whyData.totalSurplus > 0 && (
                      <span className="text-amber-900">
                        Unallocated Surplus: {formatInr(whyData.totalSurplus)}
                      </span>
                    )}
                  </div>
                )}
              </div>

              {whyLoading ? (
                <div className="p-6 text-center font-body text-body-sm text-light-on-surface-variant">
                  Loading receipt decision log...
                </div>
              ) : whyError ? (
                <div
                  role="alert"
                  className="p-3 rounded-xs bg-light-error-container text-light-on-error-container font-body text-body-sm"
                >
                  {whyError}
                </div>
              ) : !whyData || whyData.receipts.length === 0 ? (
                <div className="p-5 rounded-xs border border-light-outline-variant bg-white text-center font-body text-body-sm text-light-on-surface-variant">
                  No fee counter receipts recorded for this student yet.
                </div>
              ) : (
                <div className="border border-light-outline-variant rounded-xs bg-white overflow-hidden">
                  <table className="w-full text-left border-collapse font-body text-body-sm">
                    <thead className="bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant">
                      <tr>
                        <th className="px-3 py-2">Receipt</th>
                        <th className="px-3 py-2">Date</th>
                        <th className="px-3 py-2">Head</th>
                        <th className="px-3 py-2 text-right">Amount</th>
                        <th className="px-3 py-2">Decision</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-light-outline-variant">
                      {whyData.receipts.map((r) => (
                        <tr key={r.examFeeId} className="align-top">
                          <td className="px-3 py-2">
                            <div className="font-mono text-label-sm text-light-primary">
                              {r.receiptNo || r.receiptId}
                            </div>
                            {r.paymentRef && (
                              <div className="font-mono text-[11px] text-light-on-surface-variant">
                                {r.paymentRef}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2 font-mono text-label-sm whitespace-nowrap tabular-nums">
                            {r.receiptDate || '—'}
                          </td>
                          <td className="px-3 py-2 text-label-sm">
                            <div>{r.feeHead}</div>
                            <div className="text-[11px] text-light-on-surface-variant">
                              {r.feeType}
                            </div>
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                            <div>{formatInr(r.amount)}</div>
                            {r.decision === 'counted' && (
                              <div className="text-[11px] text-emerald-800">
                                Alloc: {formatInr(r.allocatedAmount)}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2">
                            <div className="flex flex-wrap items-center gap-1">
                              <span
                                className={`inline-block px-1.5 py-0.5 rounded-xs border font-label text-[11px] ${
                                  r.decision === 'counted'
                                    ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                    : 'bg-slate-100 text-slate-800 border-slate-300'
                                }`}
                              >
                                {r.decision === 'counted' ? 'Counted' : 'Not counted'}
                              </span>
                              {r.decision === 'counted' &&
                                r.allocations &&
                                r.allocations.map((alloc, aIdx) => (
                                  <span
                                    key={`${r.examFeeId}-alloc-${aIdx}`}
                                    className={`inline-block px-1.5 py-0.5 rounded-xs border font-label text-[10px] uppercase tracking-wide ${
                                      alloc.matchMode === 'manual'
                                        ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                                        : 'bg-emerald-50 text-emerald-900 border-emerald-200'
                                    }`}
                                  >
                                    {alloc.matchMode === 'manual' ? 'manual' : 'auto'}
                                  </span>
                                ))}
                            </div>
                            <div className="mt-1 text-[12px] text-light-on-surface-variant leading-snug">
                              {r.reason}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
};
