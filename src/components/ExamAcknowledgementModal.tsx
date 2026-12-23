import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  ExamAcknowledgementRecord,
  ExamNotificationRecord,
} from '../types/academic';
import {
  amountToIndianWords,
  deriveAckAcademicYear,
  formatAckCourseOnly,
  formatAckDate,
  formatAckDateTime,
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
  const [logoFailed, setLogoFailed] = useState(false);

  useEffect(() => {
    setLogoFailed(false);
    setShowVoidForm(false);
    setVoidError('');
  }, [acknowledgement?.id]);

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

  const cleanNotificationTitle = notification ? stripBbaFromText(notification.title) : '';
  const cleanCourse = formatAckCourseOnly(studentMeta?.course);
  const amountWords = amountToIndianWords(acknowledgement.totalFeePaid);
  const issueDateStr = formatAckDate(acknowledgement.issuedAt);
  const academicYear = deriveAckAcademicYear(
    notification?.sessionLabel,
    notification?.examStartDate,
    acknowledgement.issuedAt,
  );

  const paidSectionsCount = paidRegular.length + paidSupp.length;
  const totalPapersCount =
    paidRegular.reduce((sum, r) => sum + r.papers.length, 0) +
    paidSupp.reduce((sum, s) => sum + s.papers.length, 0);
  const isDenseLayout = paidSectionsCount > 1 || totalPapersCount > 7;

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

  const modalTree = (
    <div
      id="ack-print-portal"
      role="dialog"
      aria-modal="true"
      aria-label="Examination Fee Acknowledgement"
      className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-2 sm:p-4"
    >
      <style>{'@media print { @page { size: A4 portrait; margin: 5mm 7mm; } }'}</style>

      <div className="ack-dialog-frame w-full max-w-[222mm] max-h-[95vh] overflow-hidden rounded-sm bg-white border border-neutral-300 shadow-2xl flex flex-col">
        {/* Top Dialog Action Bar (hidden during printing) */}
        <div className="px-4 py-2 bg-neutral-100 border-b border-neutral-300 flex flex-wrap items-center justify-between gap-2 print:hidden shrink-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-label text-label-md text-neutral-900">
              Examination Fee Acknowledgement
            </span>
            <span aria-hidden="true" className="text-neutral-400">
              ·
            </span>
            <span className="text-xs text-neutral-600">
              Prints in top half of A4 portrait (210 × 148 mm)
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={`/verify?ack=${encodeURIComponent(acknowledgement.acknowledgementNo)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xs border border-neutral-700 text-neutral-900 bg-white hover:bg-neutral-50 font-label text-label-sm"
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                verified
              </span>
              <span>Verify Page</span>
            </a>
            <button
              type="button"
              onClick={handlePrint}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xs bg-neutral-900 text-white hover:bg-black font-label text-label-sm cursor-pointer"
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                print
              </span>
              <span>Print Acknowledgement</span>
            </button>
            {canVoid && acknowledgement.status === 'Issued' && (
              <button
                type="button"
                onClick={() => setShowVoidForm((v) => !v)}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xs border border-red-300 bg-red-50 text-red-900 font-label text-label-sm cursor-pointer"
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
              className="px-2.5 py-1.5 rounded-xs border border-neutral-400 bg-white text-neutral-900 hover:bg-neutral-50 font-label text-label-sm cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>

        {/* Void / Reissue Form Panel (hidden during printing) */}
        {showVoidForm && canVoid && acknowledgement.status === 'Issued' && (
          <div className="p-4 bg-red-50 border-b border-red-300 flex flex-col gap-2.5 print:hidden shrink-0">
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
                className="px-3.5 py-1.5 rounded-sm bg-neutral-900 text-white font-label text-label-sm cursor-pointer disabled:opacity-60"
              >
                {submittingVoid ? 'Processing...' : 'Void & Reissue'}
              </button>
            </div>
          </div>
        )}

        {/* Screen Preview Workspace */}
        <div className="ack-scroll-stage flex-1 overflow-y-auto bg-neutral-200 p-3 sm:p-5 print:p-0 print:bg-white">
          {/* Printable Sheet: strictly sized for A4 Portrait Top Half (210 × 148 mm) */}
          <article
            id="ack-print-sheet"
            className={`mx-auto w-full max-w-[196mm] bg-white text-black border border-black print:border print:border-black flex flex-col justify-between ${
              isDenseLayout ? 'px-3.5 py-2.5 gap-1.5' : 'px-4 py-3 gap-2'
            }`}
          >
            {/* 1. Institutional Header + Title + Ack/Token/Date/Year */}
            <header
              className={`border-b border-black flex items-start justify-between gap-3 ${
                isDenseLayout ? 'pb-1.5' : 'pb-2'
              }`}
            >
              <div className="flex items-start gap-2.5 min-w-0">
                {!logoFailed ? (
                  <img
                    src="/assets/rgil-logo.png"
                    alt="Rajiv Gandhi Institute of Law, Kakinada"
                    onError={() => setLogoFailed(true)}
                    className={`${
                      isDenseLayout ? 'w-10 h-10' : 'w-12 h-12'
                    } object-contain shrink-0 bg-white`}
                  />
                ) : (
                  <div
                    aria-hidden="true"
                    className={`${
                      isDenseLayout ? 'w-10 h-10 text-[9px]' : 'w-12 h-12 text-[10px]'
                    } rounded-full border border-black flex items-center justify-center font-bold tracking-tight shrink-0 bg-white text-black`}
                  >
                    RGIL
                  </div>
                )}
                <div className="min-w-0">
                  <div
                    className={`font-display font-bold uppercase tracking-wide text-black leading-tight ${
                      isDenseLayout ? 'text-[12.5px]' : 'text-[13.5px]'
                    }`}
                  >
                    RAJIV GANDHI INSTITUTE OF LAW, KAKINADA
                  </div>
                  <h1
                    className={`font-bold text-black tracking-tight leading-tight mt-0.5 ${
                      isDenseLayout ? 'text-[13px]' : 'text-[14px]'
                    }`}
                  >
                    Examination Fee Acknowledgement
                  </h1>
                  {(cleanNotificationTitle || notification?.sessionLabel) && (
                    <div className="text-[9px] leading-tight text-neutral-700 mt-0.5 break-words">
                      {cleanNotificationTitle}
                      {notification?.sessionLabel &&
                      !cleanNotificationTitle
                        .toLowerCase()
                        .includes(notification.sessionLabel.toLowerCase())
                        ? ` (${notification.sessionLabel})`
                        : ''}
                    </div>
                  )}
                </div>
              </div>

              <div className="shrink-0 text-right tabular-nums text-[9.5px] leading-snug border-l border-neutral-300 pl-2.5">
                <div>
                  <span className="text-neutral-600">Ack No: </span>
                  <strong className="font-mono text-black">{acknowledgement.acknowledgementNo}</strong>
                </div>
                <div>
                  <span className="text-neutral-600">Token No: </span>
                  <strong className="font-mono text-black">{acknowledgement.verificationToken}</strong>
                </div>
                <div>
                  <span className="text-neutral-600">Date: </span>
                  <strong className="text-black">{issueDateStr}</strong>
                  <span className="mx-1 text-neutral-400">|</span>
                  <span className="text-neutral-600">AY: </span>
                  <strong className="text-black">{academicYear}</strong>
                </div>
                {acknowledgement.replacesAckNo && (
                  <div className="text-[8.5px] text-neutral-700">
                    Replaces: <span className="font-mono">{acknowledgement.replacesAckNo}</span>
                  </div>
                )}
              </div>
            </header>

            {acknowledgement.status === 'Voided' && (
              <div className="px-2.5 py-1 border border-red-800 bg-white text-red-900 text-[9.5px] leading-tight">
                <strong>VOIDED ACKNOWLEDGEMENT</strong> —{' '}
                {acknowledgement.voidReason ? `${acknowledgement.voidReason} · ` : ''}
                Voided by {acknowledgement.voidedBy || 'staff'} on{' '}
                {formatAckDateTime(acknowledgement.voidedAt)}.
              </div>
            )}

            {/* 2. Student Details Strip (thin hairline grid, white background) */}
            <section
              aria-label="Student Details"
              className="border border-neutral-400 bg-white grid grid-cols-12 divide-x divide-neutral-300 text-[10px] leading-tight"
            >
              <div className="col-span-5 px-2 py-1 min-w-0">
                <div className="text-[8px] uppercase tracking-wider text-neutral-600">
                  Student Name
                </div>
                <div className="font-bold text-black break-words mt-0.5">
                  {studentMeta?.fullName || 'On Record'}
                </div>
              </div>
              <div className="col-span-3 px-2 py-1 min-w-0">
                <div className="text-[8px] uppercase tracking-wider text-neutral-600">
                  Roll / Reg No
                </div>
                <div className="font-mono font-bold text-black tabular-nums mt-0.5">
                  {acknowledgement.rollNo}
                </div>
              </div>
              <div className="col-span-2 px-2 py-1 min-w-0">
                <div className="text-[8px] uppercase tracking-wider text-neutral-600">Course</div>
                <div className="font-semibold text-black mt-0.5">{cleanCourse}</div>
              </div>
              <div className="col-span-2 px-2 py-1 min-w-0">
                <div className="text-[8px] uppercase tracking-wider text-neutral-600">Batch</div>
                <div className="font-semibold text-black tabular-nums mt-0.5">
                  {studentMeta?.batch || '—'}
                </div>
              </div>
            </section>

            {/* 3. Paid Semesters & Subjects (each paid Regular / Supplementary rendered separately in 2 columns) */}
            <section aria-label="Paid Examination Subjects" className="flex flex-col gap-1.5">
              {paidRegular.map((reg) => (
                <div
                  key={`reg-${reg.semester}`}
                  className="border border-neutral-400 bg-white"
                >
                  <div className="px-2 py-1 border-b border-neutral-300 flex items-center justify-between gap-2 text-[10px] leading-tight">
                    <span className="font-bold text-black">
                      Semester {reg.semester} — Regular ({reg.papers.length} subject
                      {reg.papers.length === 1 ? '' : 's'})
                    </span>
                    {reg.optionalPaperCode && (
                      <span className="text-[9px] text-neutral-700 text-right">
                        Optional: <span className="font-mono font-semibold text-black">{reg.optionalPaperCode}</span>
                        {reg.optionalPaperName ? ` (${reg.optionalPaperName})` : ''}
                      </span>
                    )}
                  </div>
                  <ul
                    className={`grid grid-cols-2 gap-x-3 px-2 ${
                      isDenseLayout
                        ? 'py-1 gap-y-0.5 text-[8.8px] leading-[1.22]'
                        : 'py-1.5 gap-y-1 text-[9.8px] leading-[1.28]'
                    }`}
                  >
                    {reg.papers.map((p, idx) => (
                      <li
                        key={`reg-${reg.semester}-${p.paperCode}`}
                        className="flex items-baseline gap-1 min-w-0 text-black"
                      >
                        <span className="text-neutral-500 tabular-nums shrink-0">{idx + 1}.</span>
                        <span className="font-mono font-semibold shrink-0">{p.paperCode}</span>
                        <span className="break-words">
                          {p.paperName}
                          {p.paperType === 'optional' ? ' (Opt)' : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}

              {paidSupp.map((supp) => (
                <div
                  key={`supp-${supp.semester}`}
                  className="border border-neutral-400 bg-white"
                >
                  <div className="px-2 py-1 border-b border-neutral-300 flex items-center justify-between gap-2 text-[10px] leading-tight">
                    <span className="font-bold text-black">
                      Semester {supp.semester} — Supplementary ({supp.papers.length} subject
                      {supp.papers.length === 1 ? '' : 's'})
                    </span>
                    <span className="text-[9px] text-neutral-700">Arrear / Backlog</span>
                  </div>
                  <ul
                    className={`grid grid-cols-2 gap-x-3 px-2 ${
                      isDenseLayout
                        ? 'py-1 gap-y-0.5 text-[8.8px] leading-[1.22]'
                        : 'py-1.5 gap-y-1 text-[9.8px] leading-[1.28]'
                    }`}
                  >
                    {supp.papers.map((p, idx) => (
                      <li
                        key={`supp-${supp.semester}-${p.paperCode}`}
                        className="flex items-baseline gap-1 min-w-0 text-black"
                      >
                        <span className="text-neutral-500 tabular-nums shrink-0">{idx + 1}.</span>
                        <span className="font-mono font-semibold shrink-0">{p.paperCode}</span>
                        <span className="break-words">
                          {p.paperName}
                          {p.needsVerification ? ' (Verify)' : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>

            {/* 4. Amount Paid (Digits & Words — pure white ink-saving rule) */}
            <section
              aria-label="Payment Summary"
              className={`border border-black bg-white flex flex-wrap items-center justify-between gap-2 tabular-nums ${
                isDenseLayout ? 'px-2.5 py-1' : 'px-3 py-1.5'
              }`}
            >
              <div className="flex items-baseline gap-2">
                <span className="text-[9.5px] uppercase tracking-wider font-semibold text-neutral-700">
                  Amount Paid:
                </span>
                <span
                  className={`font-bold text-black leading-none ${
                    isDenseLayout ? 'text-[14px]' : 'text-[15.5px]'
                  }`}
                >
                  {formatInr(acknowledgement.totalFeePaid)}
                </span>
              </div>
              <div className={`font-semibold text-black ${isDenseLayout ? 'text-[10px]' : 'text-[11px]'}`}>
                Amount in Words: {amountWords}
              </div>
            </section>

            {/* 5. Footer: Receipt No, Transaction Ref, Issued By & Signature Space */}
            <footer
              className={`border-t border-neutral-400 flex items-end justify-between gap-4 tabular-nums ${
                isDenseLayout ? 'pt-1.5 text-[9px]' : 'pt-2 text-[9.5px]'
              }`}
            >
              <div className="flex flex-col gap-0.5 min-w-0 text-black">
                <div>
                  <span className="text-neutral-600">Receipt No: </span>
                  <span className="font-mono font-semibold">
                    {acknowledgement.receiptNos.length > 0
                      ? acknowledgement.receiptNos.join(', ')
                      : '—'}
                  </span>
                  <span className="mx-2 text-neutral-400">|</span>
                  <span className="text-neutral-600">Transaction Ref: </span>
                  <span className="font-mono font-semibold">
                    {acknowledgement.transactionIds.length > 0
                      ? acknowledgement.transactionIds.join(', ')
                      : '—'}
                  </span>
                </div>
                <div>
                  <span className="text-neutral-600">Issued By: </span>
                  <strong className="font-semibold text-black">{acknowledgement.issuedBy}</strong>
                  <span className="mx-1.5 text-neutral-400">·</span>
                  <span className="text-neutral-700">
                    {formatAckDateTime(acknowledgement.issuedAt)}
                  </span>
                </div>
              </div>

              <div className="shrink-0 text-center w-44">
                <div className={isDenseLayout ? 'h-5' : 'h-7'} />
                <div className="border-t border-black pt-0.5 text-[8.8px] font-semibold text-black">
                  Authorised Signatory
                </div>
              </div>
            </footer>
          </article>

          <p className="mt-2.5 text-center text-xs text-neutral-600 print:hidden">
            Only the receipt above prints, positioned in the top half (210 × 148 mm) of an A4
            portrait sheet.
          </p>
        </div>
      </div>
    </div>
  );

  return createPortal(modalTree, document.body);
};
