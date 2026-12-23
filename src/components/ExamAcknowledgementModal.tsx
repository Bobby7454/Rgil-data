import React, { useState } from 'react';
import type {
  ExamAcknowledgementRecord,
  ExamNotificationRecord,
} from '../types/academic';

export interface ExamAcknowledgementStudentMeta {
  fullName?: string;
  fatherName?: string;
  course?: string;
  batch?: string;
}

interface ExamAcknowledgementModalProps {
  acknowledgement: ExamAcknowledgementRecord | null;
  notification: ExamNotificationRecord | null;
  studentMeta?: ExamAcknowledgementStudentMeta | null;
  canVoid: boolean;
  onClose: () => void;
  onVoid: (ackId: string, options: { reason: string; reissue: boolean }) => Promise<void>;
}

function formatInr(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) return '₹0';
  const num = Number(amount);
  return `₹${num.toLocaleString('en-IN', {
    minimumFractionDigits: num % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export const ExamAcknowledgementModal: React.FC<ExamAcknowledgementModalProps> = ({
  acknowledgement,
  notification,
  studentMeta,
  canVoid,
  onClose,
  onVoid,
}) => {
  const [showVoidForm, setShowVoidForm] = useState(false);
  const [voidReason, setVoidReason] = useState('');
  const [submittingVoid, setSubmittingVoid] = useState(false);
  const [voidError, setVoidError] = useState('');

  if (!acknowledgement) return null;

  const balance = Math.max(
    0,
    Number(((acknowledgement.totalFeeDue || 0) - (acknowledgement.totalFeePaid || 0)).toFixed(2)),
  );

  const handleVoidSubmit = async (reissue: boolean) => {
    const cleanReason = voidReason.trim();
    if (!cleanReason) {
      setVoidError('Enter a mandatory reason before voiding this acknowledgement.');
      return;
    }
    setVoidError('');
    setSubmittingVoid(true);
    try {
      await onVoid(acknowledgement.id, { reason: cleanReason, reissue });
      setShowVoidForm(false);
      setVoidReason('');
    } finally {
      setSubmittingVoid(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4 print:static print:bg-white print:p-0"
    >
      <div className="w-full max-w-3xl max-h-[92vh] overflow-y-auto rounded-sm bg-white border-2 border-[#002147] flex flex-col print:max-h-none print:overflow-visible print:border-[#002147]">
        {/* Action Bar (hidden when printing) */}
        <div className="px-4 py-2.5 bg-[#f4f6f9] border-b border-light-outline-variant flex flex-wrap items-center justify-between gap-2 print:hidden">
          <span className="font-label text-label-md text-[#002147]">
            Examination Fee Acknowledgement Receipt
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={`/verify?ack=${encodeURIComponent(acknowledgement.acknowledgementNo)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xs border border-[#002147] text-[#002147] bg-white hover:bg-[#fdf8e6] font-label text-label-sm"
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                verified
              </span>
              <span>Verify Page</span>
            </a>
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xs bg-[#002147] text-white font-label text-label-sm cursor-pointer"
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                print
              </span>
              <span>Print Receipt</span>
            </button>
            {canVoid && acknowledgement.status === 'Issued' && (
              <button
                type="button"
                onClick={() => setShowVoidForm((v) => !v)}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xs border border-red-300 bg-red-50 text-red-800 font-label text-label-sm cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  block
                </span>
                <span>{showVoidForm ? 'Cancel Void' : 'Void / Reissue'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-2.5 py-1.5 rounded-xs border border-light-outline-variant bg-white font-label text-label-sm cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>

        {/* Void / Reissue Form Panel */}
        {showVoidForm && canVoid && acknowledgement.status === 'Issued' && (
          <div className="p-4 bg-red-50 border-b border-red-300 flex flex-col gap-2.5 print:hidden">
            <div className="font-label text-label-md text-red-900">
              Void Acknowledgement {acknowledgement.acknowledgementNo}
            </div>
            <p className="font-body text-body-sm text-red-900">
              Voiding marks this acknowledgement invalid in the audit log. You can also Void &amp;
              Reissue in one step to immediately generate an updated replacement acknowledgement.
            </p>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-sm text-red-950">Reason for Voiding *</span>
              <input
                type="text"
                value={voidReason}
                onChange={(e) => {
                  setVoidReason(e.target.value);
                  setVoidError('');
                }}
                placeholder="e.g. Revised optional paper / correction to counter receipt allocation"
                className="px-3 py-2 rounded-sm border border-red-300 bg-white font-body text-body-md"
              />
            </label>
            {voidError && <div className="font-body text-body-sm text-red-800">{voidError}</div>}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={submittingVoid}
                onClick={() => void handleVoidSubmit(false)}
                className="px-3.5 py-1.5 rounded-sm bg-red-700 text-white font-label text-label-sm cursor-pointer disabled:opacity-60"
              >
                {submittingVoid ? 'Processing...' : 'Void Only'}
              </button>
              <button
                type="button"
                disabled={submittingVoid}
                onClick={() => void handleVoidSubmit(true)}
                className="px-3.5 py-1.5 rounded-sm bg-[#002147] text-[#c9a227] border border-[#c9a227] font-label text-label-sm cursor-pointer disabled:opacity-60"
              >
                {submittingVoid ? 'Processing...' : 'Void & Reissue'}
              </button>
            </div>
          </div>
        )}

        {/* Receipt Body (Flat Navy & Gold Official Header) */}
        <div className="p-6 flex flex-col gap-4">
          <header className="bg-[#002147] text-white p-4 border-b-4 border-[#c9a227] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <div className="text-[11px] uppercase tracking-wider text-[#c9a227] font-semibold">
                RGIL Academic Records · Examination Cell
              </div>
              <h2 className="text-lg font-bold tracking-tight">
                Combined Examination Fee Acknowledgement
              </h2>
              {notification && (
                <div className="text-xs text-slate-200 mt-0.5">
                  {notification.title}
                  {notification.sessionLabel ? ` (${notification.sessionLabel})` : ''}
                  {notification.reference ? ` · Ref: ${notification.reference}` : ''}
                </div>
              )}
            </div>
            <div className="text-left sm:text-right shrink-0">
              <div className="font-mono text-sm font-bold text-[#c9a227]">
                {acknowledgement.acknowledgementNo}
              </div>
              <div className="text-[11px] text-slate-200 mt-0.5">
                Status:{' '}
                <strong
                  className={
                    acknowledgement.status === 'Voided' ? 'text-red-300' : 'text-emerald-300'
                  }
                >
                  {acknowledgement.status.toUpperCase()}
                </strong>
                {acknowledgement.isPartial && ' (PARTIAL)'}
              </div>
              <div className="font-mono text-[10px] text-slate-300 mt-0.5">
                Token: {acknowledgement.verificationToken}
              </div>
              {acknowledgement.replacesAckNo && (
                <div className="font-mono text-[10px] text-[#c9a227] mt-0.5">
                  Replaces: {acknowledgement.replacesAckNo}
                </div>
              )}
            </div>
          </header>

          {acknowledgement.status === 'Voided' && (
            <div className="p-3 rounded-xs bg-red-50 border border-red-400 text-red-950 font-body text-body-sm">
              <strong>THIS ACKNOWLEDGEMENT IS VOIDED.</strong>{' '}
              {acknowledgement.voidReason ? `Reason: ${acknowledgement.voidReason}. ` : ''}
              Voided by {acknowledgement.voidedBy || 'staff'} on{' '}
              {acknowledgement.voidedAt
                ? new Date(acknowledgement.voidedAt).toLocaleString('en-IN')
                : '—'}
              .
            </div>
          )}

          {acknowledgement.isPartial && (
            <div className="p-3 rounded-xs bg-amber-50 border border-amber-400 text-amber-950 font-body text-body-sm">
              <strong>Partial Acknowledgement Notice:</strong> Issued with unpaid balance remaining.{' '}
              {acknowledgement.partialReason
                ? `Staff Reason: ${acknowledgement.partialReason}`
                : ''}
            </div>
          )}

          {/* Student Identity Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3 bg-[#f7f8fa] border border-[#d6dce6] rounded-xs text-sm">
            <div>
              <div className="text-[11px] uppercase text-[#576071] font-semibold">Reg / Roll No</div>
              <div className="font-mono font-bold text-[#002147]">{acknowledgement.rollNo}</div>
            </div>
            <div>
              <div className="text-[11px] uppercase text-[#576071] font-semibold">Student Name</div>
              <div className="font-semibold text-[#14171c]">
                {studentMeta?.fullName || 'On Record'}
              </div>
            </div>
            <div>
              <div className="text-[11px] uppercase text-[#576071] font-semibold">Programme</div>
              <div className="text-[#14171c]">{studentMeta?.course || '—'}</div>
            </div>
            <div>
              <div className="text-[11px] uppercase text-[#576071] font-semibold">Batch</div>
              <div className="text-[#14171c]">{studentMeta?.batch || '—'}</div>
            </div>
          </div>

          {/* Regular Examination Component Section */}
          {acknowledgement.regularSummary.length > 0 && (
            <section className="border border-[#d6dce6] rounded-xs overflow-hidden">
              <div className="px-3 py-2 bg-[#002147] text-[#c9a227] font-semibold text-xs uppercase tracking-wide">
                Regular Examination Component(s)
              </div>
              <div className="divide-y divide-[#e3e7ee]">
                {acknowledgement.regularSummary.map((reg) => (
                  <div key={reg.semester} className="p-3 flex flex-col gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                      <span className="font-bold text-[#002147]">
                        Semester {reg.semester} (Regular)
                      </span>
                      <span className="tabular-nums text-xs">
                        Fee Due: <strong>{formatInr(reg.feeDue)}</strong> · Paid:{' '}
                        <strong>{formatInr(reg.feePaid)}</strong> · Status:{' '}
                        <strong>{reg.status}</strong>
                      </span>
                    </div>
                    {reg.optionalPaperCode && (
                      <div className="text-xs px-2.5 py-1 bg-[#fdf8e6] border border-[#c9a227] text-[#002147]">
                        Selected Optional Paper:{' '}
                        <strong className="font-mono">{reg.optionalPaperCode}</strong> —{' '}
                        {reg.optionalPaperName}
                      </div>
                    )}
                    <ul className="grid grid-cols-1 sm:grid-cols-2 gap-1 text-xs text-[#14171c]">
                      {reg.papers.map((p) => (
                        <li
                          key={p.paperCode}
                          className="px-2 py-1 bg-[#f7f8fa] border border-[#e3e7ee] flex items-center justify-between gap-2"
                        >
                          <span>
                            <span className="font-mono text-[#002147] mr-1">{p.paperCode}</span>
                            {p.paperName}
                          </span>
                          {p.paperType === 'optional' && (
                            <span className="px-1 py-0.5 bg-[#002147] text-[#c9a227] text-[10px] font-semibold">
                              OPT
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Supplementary Examination Component Section (Grouped by Semester) */}
          {acknowledgement.supplementarySummary.length > 0 && (
            <section className="border border-[#d6dce6] rounded-xs overflow-hidden">
              <div className="px-3 py-2 bg-[#002147] text-[#c9a227] font-semibold text-xs uppercase tracking-wide">
                Supplementary Examination Component(s)
              </div>
              <div className="divide-y divide-[#e3e7ee]">
                {acknowledgement.supplementarySummary.map((supp) => (
                  <div key={supp.semester} className="p-3 flex flex-col gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                      <span className="font-bold text-[#002147]">
                        Semester {supp.semester} Backlog ({supp.papers.length} paper
                        {supp.papers.length === 1 ? '' : 's'})
                        {supp.appliedRule === 'seminar_flat' ? ' · Seminar Flat Rule' : ''}
                      </span>
                      <span className="tabular-nums text-xs">
                        Fee Due: <strong>{formatInr(supp.feeDue)}</strong> · Paid:{' '}
                        <strong>{formatInr(supp.feePaid)}</strong> · Status:{' '}
                        <strong>{supp.status}</strong>
                      </span>
                    </div>
                    <ul className="grid grid-cols-1 sm:grid-cols-2 gap-1 text-xs text-[#14171c]">
                      {supp.papers.map((p) => (
                        <li
                          key={p.paperCode}
                          className="px-2 py-1 bg-[#f7f8fa] border border-[#e3e7ee] flex items-center justify-between gap-2"
                        >
                          <span>
                            <span className="font-mono text-[#002147] mr-1">{p.paperCode}</span>
                            {p.paperName}
                          </span>
                          {p.needsVerification && (
                            <span className="px-1 py-0.5 bg-amber-100 text-amber-900 border border-amber-300 text-[10px]">
                              Please verify
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Optional Papers Summary Table */}
          {acknowledgement.optionalSummary.length > 0 && (
            <section className="border border-[#d6dce6] rounded-xs p-3 bg-[#f7f8fa] text-xs">
              <div className="font-bold text-[#002147] mb-1">Optional Papers Recorded</div>
              <div className="flex flex-wrap gap-2">
                {acknowledgement.optionalSummary.map((opt) => (
                  <span
                    key={`${opt.semester}-${opt.paperCode}`}
                    className="px-2 py-1 bg-white border border-[#d6dce6]"
                  >
                    Sem {opt.semester}: <strong className="font-mono">{opt.paperCode}</strong>{' '}
                    {opt.paperName}
                    {opt.needsVerification ? ' (Please verify)' : ''}
                  </span>
                ))}
              </div>
            </section>
          )}

          {/* Fee & Matched Counter Transactions Footer */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3.5 border-2 border-[#002147] bg-[#fdf8e6] text-sm tabular-nums">
            <div>
              <div className="text-[11px] uppercase text-[#576071] font-semibold">Total Fee Due</div>
              <div className="text-lg font-bold text-[#002147]">
                {formatInr(acknowledgement.totalFeeDue)}
              </div>
            </div>
            <div>
              <div className="text-[11px] uppercase text-[#576071] font-semibold">Total Fee Paid</div>
              <div className="text-lg font-bold text-emerald-800">
                {formatInr(acknowledgement.totalFeePaid)}
              </div>
            </div>
            <div>
              <div className="text-[11px] uppercase text-[#576071] font-semibold">Balance</div>
              <div className="text-lg font-bold text-[#002147]">{formatInr(balance)}</div>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs text-[#576071] pt-2 border-t border-[#d6dce6]">
            <div>
              <div>
                <strong>Receipt No(s):</strong>{' '}
                {acknowledgement.receiptNos.length > 0
                  ? acknowledgement.receiptNos.join(', ')
                  : '—'}
              </div>
              <div>
                <strong>Transaction Ref(s):</strong>{' '}
                <span className="font-mono">
                  {acknowledgement.transactionIds.length > 0
                    ? acknowledgement.transactionIds.join(', ')
                    : '—'}
                </span>
              </div>
            </div>
            <div className="sm:text-right">
              <div>
                Issued by <strong>{acknowledgement.issuedBy}</strong>
              </div>
              <div>
                {acknowledgement.issuedAt
                  ? new Date(acknowledgement.issuedAt).toLocaleString('en-IN')
                  : '—'}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
