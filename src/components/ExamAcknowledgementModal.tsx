import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  ExamAcknowledgementRecord,
  ExamNotificationRecord,
} from '../types/academic';
import {
  amountToIndianWords,
  formatAckDateTime,
  getAcknowledgementReceiptTitle,
  getPaidRegularComponents,
  getPaidSupplementaryComponents,
  markAckAsPrinted,
  stripBbaFromText,
} from '../utils/acknowledgementFormat';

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

  useEffect(() => {
    if (!acknowledgement) return;
    document.body.classList.add('ack-print-active');
    const handleAfterPrint = () => {
      markAckAsPrinted(acknowledgement.id);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submittingVoid) {
        onClose();
      }
    };
    window.addEventListener('afterprint', handleAfterPrint);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.classList.remove('ack-print-active');
      window.removeEventListener('afterprint', handleAfterPrint);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [acknowledgement, onClose, submittingVoid]);

  if (!acknowledgement || typeof document === 'undefined') return null;

  const paidRegular = getPaidRegularComponents(
    acknowledgement.regularSummary,
    acknowledgement.totalFeePaid,
  );
  const paidSupp = getPaidSupplementaryComponents(
    acknowledgement.supplementarySummary,
    acknowledgement.totalFeePaid,
  );
  const receiptTitle = getAcknowledgementReceiptTitle(paidRegular, paidSupp);
  const cleanNotificationTitle = notification ? stripBbaFromText(notification.title) : '';
  const cleanCourse = studentMeta?.course ? stripBbaFromText(studentMeta.course) : '—';
  const amountWords = amountToIndianWords(acknowledgement.totalFeePaid);

  const handlePrint = () => {
    markAckAsPrinted(acknowledgement.id);
    window.print();
  };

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

  const totalPapersCount =
    paidRegular.reduce((sum, r) => sum + r.papers.length, 0) +
    paidSupp.reduce((sum, s) => sum + s.papers.length, 0);
  const useThreeColumnPapers = totalPapersCount > 8;

  const modalTree = (
    <div
      id="ack-print-portal"
      role="dialog"
      aria-modal="true"
      aria-label={receiptTitle}
      className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-3 sm:p-4"
    >
      <style>{'@media print { @page { size: A5 landscape; margin: 6mm; } }'}</style>
      <div className="ack-dialog-frame w-full max-w-[820px] max-h-[94vh] overflow-y-auto rounded-sm bg-white border-2 border-[#002147] flex flex-col">
        {/* Action Bar (hidden when printing) */}
        <div className="px-4 py-2 bg-[#f4f6f9] border-b border-light-outline-variant flex flex-wrap items-center justify-between gap-2 print:hidden">
          <span className="font-label text-label-md text-[#002147]">
            {receiptTitle} · A5 Landscape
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
              onClick={handlePrint}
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

        {/* Single-Page A5 Landscape Receipt Sheet */}
        <div
          id="ack-print-sheet"
          className="p-4 sm:p-5 print:p-0 flex flex-col gap-2.5 text-[#14171c]"
        >
          {/* Official Header */}
          <header className="bg-[#002147] text-white px-3.5 py-2.5 border-b-2 border-[#c9a227] flex flex-col sm:flex-row print:flex-row sm:items-start print:items-start justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-[16px] leading-tight font-bold tracking-tight text-white">
                {receiptTitle}
              </h2>
              {notification && (
                <div className="text-[11px] leading-snug text-slate-200 mt-1">
                  {cleanNotificationTitle}
                  {notification.sessionLabel ? ` (${notification.sessionLabel})` : ''}
                  {notification.reference ? ` · Ref: ${notification.reference}` : ''}
                </div>
              )}
            </div>
            <div className="text-left sm:text-right print:text-right shrink-0 tabular-nums">
              <div className="font-mono text-[13px] font-bold text-[#c9a227]">
                {acknowledgement.acknowledgementNo}
              </div>
              <div className="text-[10.5px] text-slate-200 mt-0.5">
                Status:{' '}
                <strong
                  className={
                    acknowledgement.status === 'Voided' ? 'text-red-300' : 'text-emerald-300'
                  }
                >
                  {acknowledgement.status.toUpperCase()}
                </strong>
              </div>
              <div className="font-mono text-[10px] text-slate-300">
                Token: {acknowledgement.verificationToken}
              </div>
              {acknowledgement.replacesAckNo && (
                <div className="font-mono text-[10px] text-[#c9a227]">
                  Replaces: {acknowledgement.replacesAckNo}
                </div>
              )}
            </div>
          </header>

          {acknowledgement.status === 'Voided' && (
            <div className="px-3 py-1.5 rounded-xs bg-red-50 border border-red-400 text-red-950 text-[11px]">
              <strong>THIS ACKNOWLEDGEMENT IS VOIDED.</strong>{' '}
              {acknowledgement.voidReason ? `Reason: ${acknowledgement.voidReason}. ` : ''}
              Voided by {acknowledgement.voidedBy || 'staff'} on{' '}
              {formatAckDateTime(acknowledgement.voidedAt)}.
            </div>
          )}

          {/* Student Identity Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 print:grid-cols-4 gap-2 px-3 py-2 bg-[#f7f8fa] border border-[#d6dce6] rounded-xs text-xs">
            <div>
              <div className="text-[9.5px] uppercase tracking-wider text-[#576071] font-semibold">
                Reg / Roll No
              </div>
              <div className="font-mono font-bold text-[12.5px] text-[#002147] tabular-nums">
                {acknowledgement.rollNo}
              </div>
            </div>
            <div>
              <div className="text-[9.5px] uppercase tracking-wider text-[#576071] font-semibold">
                Student Name
              </div>
              <div className="font-semibold text-[12px] text-[#14171c] truncate">
                {studentMeta?.fullName || 'On Record'}
              </div>
            </div>
            <div>
              <div className="text-[9.5px] uppercase tracking-wider text-[#576071] font-semibold">
                Programme
              </div>
              <div className="text-[12px] text-[#14171c]">{cleanCourse}</div>
            </div>
            <div>
              <div className="text-[9.5px] uppercase tracking-wider text-[#576071] font-semibold">
                Batch
              </div>
              <div className="text-[12px] text-[#14171c] tabular-nums">
                {studentMeta?.batch || '—'}
              </div>
            </div>
          </div>

          {/* Paid Regular Semester(s) & Subjects */}
          {paidRegular.length > 0 && (
            <section className="border border-[#d6dce6] rounded-xs overflow-hidden">
              <div className="px-3 py-1 bg-[#f0f3f8] border-b border-[#d6dce6] text-[#002147] font-semibold text-[10.5px] uppercase tracking-wide">
                Regular Examination Subjects
              </div>
              <div className="divide-y divide-[#e3e7ee]">
                {paidRegular.map((reg) => (
                  <div key={`reg-${reg.semester}`} className="px-3 py-2 flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-bold text-[#002147]">
                        Semester {reg.semester} (Regular)
                      </span>
                      {reg.optionalPaperCode && (
                        <span className="text-[10.5px] text-[#002147]">
                          Optional:{' '}
                          <strong className="font-mono">{reg.optionalPaperCode}</strong>
                          {reg.optionalPaperName ? ` — ${reg.optionalPaperName}` : ''}
                        </span>
                      )}
                    </div>
                    <ul
                      className={`grid gap-1 text-[10.5px] leading-tight text-[#14171c] ${
                        useThreeColumnPapers
                          ? 'grid-cols-2 sm:grid-cols-3 print:grid-cols-3'
                          : 'grid-cols-1 sm:grid-cols-2 print:grid-cols-2'
                      }`}
                    >
                      {reg.papers.map((p) => (
                        <li
                          key={p.paperCode}
                          className="px-2 py-1 bg-[#f9fafc] border border-[#e3e7ee] flex items-center justify-between gap-1.5"
                        >
                          <span className="min-w-0">
                            <span className="font-mono font-semibold text-[#002147] mr-1">
                              {p.paperCode}
                            </span>
                            <span>{p.paperName}</span>
                          </span>
                          {p.paperType === 'optional' && (
                            <span className="px-1 py-0.5 bg-[#002147] text-[#c9a227] text-[9px] font-semibold shrink-0">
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

          {/* Paid Supplementary Semester(s) & Subjects */}
          {paidSupp.length > 0 && (
            <section className="border border-[#d6dce6] rounded-xs overflow-hidden">
              <div className="px-3 py-1 bg-[#f0f3f8] border-b border-[#d6dce6] text-[#002147] font-semibold text-[10.5px] uppercase tracking-wide">
                Supplementary Examination Subjects
              </div>
              <div className="divide-y divide-[#e3e7ee]">
                {paidSupp.map((supp) => (
                  <div key={`supp-${supp.semester}`} className="px-3 py-2 flex flex-col gap-1.5">
                    <div className="text-xs font-bold text-[#002147]">
                      Semester {supp.semester} Supplementary ({supp.papers.length} paper
                      {supp.papers.length === 1 ? '' : 's'})
                    </div>
                    <ul
                      className={`grid gap-1 text-[10.5px] leading-tight text-[#14171c] ${
                        useThreeColumnPapers
                          ? 'grid-cols-2 sm:grid-cols-3 print:grid-cols-3'
                          : 'grid-cols-1 sm:grid-cols-2 print:grid-cols-2'
                      }`}
                    >
                      {supp.papers.map((p) => (
                        <li
                          key={p.paperCode}
                          className="px-2 py-1 bg-[#f9fafc] border border-[#e3e7ee] flex items-center justify-between gap-1.5"
                        >
                          <span className="min-w-0">
                            <span className="font-mono font-semibold text-[#002147] mr-1">
                              {p.paperCode}
                            </span>
                            <span>{p.paperName}</span>
                          </span>
                          {p.needsVerification && (
                            <span className="px-1 py-0.5 bg-amber-100 text-amber-900 border border-amber-300 text-[9px] shrink-0">
                              Verify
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

          {/* Amount Paid Only (Digits & Words) */}
          <div className="px-3.5 py-2.5 border-2 border-[#002147] bg-[#fdf8e6] flex flex-col sm:flex-row print:flex-row sm:items-center print:items-center justify-between gap-2 tabular-nums">
            <div className="flex items-baseline gap-2.5">
              <span className="text-[10.5px] uppercase tracking-wider text-[#576071] font-semibold">
                Amount Paid
              </span>
              <span className="text-[18px] leading-none font-bold text-[#002147]">
                {formatInr(acknowledgement.totalFeePaid)}
              </span>
            </div>
            <div className="text-[12px] font-semibold text-[#14171c] sm:text-right print:text-right">
              {amountWords}
            </div>
          </div>

          {/* Receipt Metadata & Issue Stamp */}
          <div className="flex flex-col sm:flex-row print:flex-row sm:items-center print:items-center justify-between gap-2 text-[11px] text-[#576071] pt-1.5 border-t border-[#d6dce6] tabular-nums">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5">
              <span>
                <strong>Receipt No(s):</strong>{' '}
                <span className="font-mono text-[#14171c]">
                  {acknowledgement.receiptNos.length > 0
                    ? acknowledgement.receiptNos.join(', ')
                    : '—'}
                </span>
              </span>
              <span>
                <strong>Transaction Ref(s):</strong>{' '}
                <span className="font-mono text-[#14171c]">
                  {acknowledgement.transactionIds.length > 0
                    ? acknowledgement.transactionIds.join(', ')
                    : '—'}
                </span>
              </span>
            </div>
            <div className="sm:text-right print:text-right shrink-0">
              <span>
                Issued by <strong className="text-[#14171c]">{acknowledgement.issuedBy}</strong>
              </span>
              <span className="mx-1.5">·</span>
              <span>{formatAckDateTime(acknowledgement.issuedAt)}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(modalTree, document.body);
};
