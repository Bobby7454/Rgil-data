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
  sortAckPapers,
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
  const courseWithBatch =
    studentMeta?.batch && cleanCourse !== '—'
      ? `${cleanCourse} (${studentMeta.batch})`
      : studentMeta?.batch || cleanCourse;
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
  const isCompactStack = paidSectionsCount > 1 || totalPapersCount > 8;
  const isExtremeTwoUp = totalPapersCount > 13;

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

  const paidSections = [
    ...paidRegular.map((reg) => ({
      key: `reg-${reg.semester}`,
      heading: `Subject (Semester ${reg.semester}, Regular)`,
      papers: sortAckPapers(reg.papers).map((p) => ({
        paperCode: p.paperCode,
        paperName: p.paperName,
      })),
    })),
    ...paidSupp.map((supp) => ({
      key: `supp-${supp.semester}`,
      heading: `Subject (Semester ${supp.semester}, Supplementary)`,
      papers: sortAckPapers(supp.papers).map((p) => ({
        paperCode: p.paperCode,
        paperName: `${p.paperName}${p.needsVerification ? ' (Verify)' : ''}`,
      })),
    })),
  ];

  const modalTree = (
    <div
      id="ack-print-portal"
      role="dialog"
      aria-modal="true"
      aria-label="Examination Fee Receipt"
      className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-2 sm:p-4"
    >
      <style>{'@media print { @page { size: A4 portrait; margin: 6mm 8mm; } }'}</style>

      <div className="ack-dialog-frame w-full max-w-[216mm] max-h-[95vh] overflow-hidden rounded-sm bg-white border border-neutral-300 shadow-2xl flex flex-col">
        {/* Top Dialog Action Bar (hidden during printing) */}
        <div className="px-4 py-2 bg-neutral-100 border-b border-neutral-300 flex flex-wrap items-center justify-between gap-2 print:hidden shrink-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-label text-label-md text-neutral-900">
              Examination Fee Receipt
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
              <span>Print Receipt</span>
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
          {/* Printable Sheet: Top Half of A4 Portrait (210 × 148 mm) */}
          <article
            id="ack-print-sheet"
            className={`mx-auto w-full max-w-[194mm] min-h-[132mm] bg-white text-black border border-black flex flex-col justify-between ${
              isCompactStack ? 'px-5 py-3.5 gap-2' : 'px-6 py-4 gap-2.5'
            }`}
          >
            <div className="flex flex-col gap-2.5">
              {/* 1. Header: Logo + College Name + Examination Fee Receipt + Notification */}
              <header className="border-b border-black pb-2.5 flex items-center gap-3">
                {!logoFailed ? (
                  <img
                    src="/assets/rgil-logo.png"
                    alt="Rajiv Gandhi Institute of Law, Kakinada"
                    onError={() => setLogoFailed(true)}
                    className="w-12 h-12 object-contain border border-neutral-300 p-0.5 bg-white shrink-0"
                  />
                ) : (
                  <div
                    aria-hidden="true"
                    className="w-12 h-12 rounded-full border border-black flex items-center justify-center text-[10px] font-bold shrink-0 bg-white text-black"
                  >
                    RGIL
                  </div>
                )}
                <div className="min-w-0">
                  <div className="text-[15px] font-bold uppercase tracking-tight text-black leading-tight">
                    RAJIV GANDHI INSTITUTE OF LAW, KAKINADA
                  </div>
                  <h1 className="text-[13px] font-bold text-black leading-tight mt-0.5">
                    Examination Fee Receipt
                  </h1>
                  {(cleanNotificationTitle || notification?.sessionLabel) && (
                    <div className="text-[12px] font-semibold leading-snug text-black mt-0.5 break-words">
                      {cleanNotificationTitle}
                      {notification?.sessionLabel &&
                      !cleanNotificationTitle
                        .toLowerCase()
                        .includes(notification.sessionLabel.toLowerCase())
                        ? `, ${notification.sessionLabel}`
                        : ''}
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

              {/* 2. Two-Column Student & Receipt Metadata */}
              <section
                aria-label="Student and Receipt Details"
                className="grid grid-cols-12 gap-x-6 text-[10.5px] leading-snug tabular-nums"
              >
                <div className="col-span-7 flex flex-col gap-1">
                  <div className="grid grid-cols-[74px_1fr] items-baseline gap-2">
                    <span className="text-neutral-600 text-[10px]">Name</span>
                    <span className="font-bold text-black break-words">
                      {studentMeta?.fullName || 'On Record'}
                    </span>
                  </div>
                  <div className="grid grid-cols-[74px_1fr] items-baseline gap-2">
                    <span className="text-neutral-600 text-[10px]">Roll No</span>
                    <span className="font-bold text-black tabular-nums">
                      {acknowledgement.rollNo}
                    </span>
                  </div>
                  <div className="grid grid-cols-[74px_1fr] items-baseline gap-2">
                    <span className="text-neutral-600 text-[10px]">Course</span>
                    <span className="font-bold text-black">{courseWithBatch}</span>
                  </div>
                  <div className="grid grid-cols-[74px_1fr] items-baseline gap-2">
                    <span className="text-neutral-600 text-[10px]">Acad. Year</span>
                    <span className="font-bold text-black tabular-nums">{academicYear}</span>
                  </div>
                </div>

                <div className="col-span-5 flex flex-col gap-1">
                  <div className="grid grid-cols-[74px_1fr] items-baseline gap-2">
                    <span className="text-neutral-600 text-[10px]">Date</span>
                    <span className="font-bold text-black tabular-nums">{issueDateStr}</span>
                  </div>
                  <div className="grid grid-cols-[74px_1fr] items-baseline gap-2">
                    <span className="text-neutral-600 text-[10px]">Receipt No</span>
                    <span className="font-bold text-black break-all tabular-nums">
                      {acknowledgement.receiptNos.length > 0
                        ? acknowledgement.receiptNos.join(', ')
                        : '—'}
                    </span>
                  </div>
                  <div className="grid grid-cols-[74px_1fr] items-baseline gap-2">
                    <span className="text-neutral-600 text-[10px]">Ack No</span>
                    <span className="font-bold text-black break-all tabular-nums">
                      {acknowledgement.acknowledgementNo}
                    </span>
                  </div>
                  <div className="grid grid-cols-[74px_1fr] items-baseline gap-2">
                    <span className="text-neutral-600 text-[10px]">Token No</span>
                    <span className="font-bold text-black tabular-nums">
                      {acknowledgement.verificationToken}
                    </span>
                  </div>
                </div>
              </section>

              {/* 3. Paid Semesters & Subjects Table(s) */}
              <section aria-label="Paid Examination Subjects" className="flex flex-col gap-2">
                {paidSections.map((sec) =>
                  isExtremeTwoUp ? (
                    <div key={sec.key} className="border-t border-b border-black">
                      <div className="py-1 border-b border-neutral-400 flex items-baseline justify-between gap-2 text-[9.5px] font-bold text-black">
                        <span>{sec.heading}</span>
                      </div>
                      <ul className="grid grid-cols-2 gap-x-4 py-1 gap-y-0.5 text-[8.8px] leading-tight text-black">
                        {sec.papers.map((p, idx) => (
                          <li key={`${sec.key}-${p.paperCode}`} className="flex items-baseline gap-1.5 min-w-0">
                            <span className="text-neutral-600 tabular-nums shrink-0">{idx + 1}.</span>
                            <span className="font-semibold shrink-0">{p.paperCode}</span>
                            <span className="break-words">{p.paperName}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : (
                    <table key={sec.key} className="w-full border-collapse text-left">
                      <thead>
                        <tr className="border-t border-b border-black text-[10px] font-bold text-black">
                          <th className={`w-9 font-bold ${isCompactStack ? 'py-1' : 'py-1.5'} pr-2`}>
                            No.
                          </th>
                          <th className={`w-28 font-bold ${isCompactStack ? 'py-1' : 'py-1.5'} pr-2`}>
                            Code
                          </th>
                          <th className={`font-bold ${isCompactStack ? 'py-1' : 'py-1.5'}`}>
                            <span>{sec.heading}</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-neutral-200 border-b border-black">
                        {sec.papers.map((p, idx) => (
                          <tr
                            key={`${sec.key}-${p.paperCode}`}
                            className={`text-black ${
                              isCompactStack ? 'text-[9.2px] leading-tight' : 'text-[10px] leading-snug'
                            }`}
                          >
                            <td className={`pl-1.5 pr-2 tabular-nums ${isCompactStack ? 'py-0.5' : 'py-1'}`}>
                              {idx + 1}
                            </td>
                            <td className={`pr-2 tabular-nums whitespace-nowrap ${isCompactStack ? 'py-0.5' : 'py-1'}`}>
                              {p.paperCode}
                            </td>
                            <td className={`break-words ${isCompactStack ? 'py-0.5' : 'py-1'}`}>
                              {p.paperName}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ),
                )}
              </section>

              {/* 4. Amount Paid & Transaction Ref */}
              <section aria-label="Payment Summary" className="pt-0.5 flex flex-col gap-1 tabular-nums">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="text-[14px] font-bold text-black leading-tight">
                    Amount Paid: {formatInr(acknowledgement.totalFeePaid)}
                  </div>
                  <div className="text-[10.5px] font-medium text-black">{amountWords}</div>
                </div>
                <div className="grid grid-cols-[100px_1fr] items-baseline gap-2 text-[10px]">
                  <span className="text-neutral-600">Transaction Ref</span>
                  <span className="font-bold text-black tabular-nums">
                    {acknowledgement.transactionIds.length > 0
                      ? acknowledgement.transactionIds.join(', ')
                      : '—'}
                  </span>
                </div>
              </section>
            </div>

            {/* 5. Footer: Issued By only (Authorised Signatory removed per request) */}
            <footer className="pt-3 flex items-center justify-between gap-4 text-[9.5px] text-neutral-600 tabular-nums">
              <span>
                Issued By: {acknowledgement.issuedBy} · {formatAckDateTime(acknowledgement.issuedAt)}
              </span>
              {acknowledgement.replacesAckNo && (
                <span>Replaces: {acknowledgement.replacesAckNo}</span>
              )}
            </footer>
          </article>
        </div>
      </div>
    </div>
  );

  return createPortal(modalTree, document.body);
};
