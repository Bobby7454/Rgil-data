import React, { useEffect, useState } from 'react';
import { useRecords } from '../context/RecordsContext';
import type { SavedReadmissionOrder } from '../types/academic';
import { cleanRegNoDigits, semesterToRoman } from '../utils/readmission';

interface ReadmissionOrderViewerModalProps {
  order: SavedReadmissionOrder | null;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatSavedDate(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const ReadmissionOrderViewerModal: React.FC<ReadmissionOrderViewerModalProps> = ({
  order,
  onClose,
}) => {
  const { activeStudents, fetchReadmissionOrderFile, navigate, showToast } = useRecords();
  const [activeTab, setActiveTab] = useState<'document' | 'details'>(() =>
    order?.hasFileCopy ? 'document' : 'details',
  );
  const [loadingFile, setLoadingFile] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileUrl, setFileUrl] = useState<string | null>(null);
  const [fileMime, setFileMime] = useState<string>('');
  const [fileName, setFileName] = useState<string>('');

  useEffect(() => {
    if (!order) return;
    setActiveTab(order.hasFileCopy ? 'document' : 'details');
    setFileError(null);
    setFileUrl(null);
    setFileMime(order.sourceMimeType || '');
    setFileName(order.sourceFileName || 'readmission-order');

    if (!order.hasFileCopy) return;

    let cancelled = false;
    let createdUrl: string | null = null;

    setLoadingFile(true);
    fetchReadmissionOrderFile(order.id)
      .then((res) => {
        if (cancelled) return;
        createdUrl = URL.createObjectURL(res.blob);
        setFileUrl(createdUrl);
        setFileMime(res.mimeType);
        setFileName(res.fileName || order.sourceFileName || 'readmission-order');
      })
      .catch((err) => {
        if (cancelled) return;
        setFileError(err instanceof Error ? err.message : 'Unable to load saved order copy.');
      })
      .finally(() => {
        if (!cancelled) setLoadingFile(false);
      });

    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [fetchReadmissionOrderFile, order]);

  if (!order) return null;

  const isPdf = fileMime.includes('pdf') || fileName.toLowerCase().endsWith('.pdf');
  const isImage = fileMime.startsWith('image/');

  const handleDownload = () => {
    if (!fileUrl) {
      showToast('Order copy is still loading.');
      return;
    }
    const a = document.createElement('a');
    a.href = fileUrl;
    a.download = fileName || order.sourceFileName || 'readmission-order';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const openStudentProfile = (regNo: string) => {
    const clean = cleanRegNoDigits(regNo);
    const matched = activeStudents.find((s) => cleanRegNoDigits(s.regNo) === clean);
    if (!matched) {
      showToast(`Student ${regNo} was not found in active records.`);
      return;
    }
    onClose();
    navigate('student-details', { studentId: matched.id });
  };

  const rgilEntries = order.entries.filter((e) => e.direction !== 'other_college');
  const displayEntries = rgilEntries.length > 0 ? rgilEntries : order.entries;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="order-viewer-title"
      className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden shadow-lg">
        {/* Modal Header */}
        <header className="px-5 py-3.5 border-b border-light-outline-variant bg-light-surface-container-low flex flex-wrap items-start justify-between gap-gutter-sm">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-gutter-xs">
              <h2 id="order-viewer-title" className="font-headline text-title-lg text-light-on-surface break-words">
                {order.orderNo || 'University Readmission Order'}
              </h2>
              {order.orderVerified && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-label-sm">
                  <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                    verified
                  </span>
                  <span>Verified Original Order</span>
                </span>
              )}
            </div>
            <p className="font-body text-body-md text-light-on-surface-variant">
              {order.orderDate ? `Date: ${order.orderDate} · ` : ''}
              {order.academicYear ? `AY ${order.academicYear} · ` : ''}
              Saved by <strong>{order.appliedByUsername || 'Admin'}</strong> on {formatSavedDate(order.createdAt)}
            </p>
          </div>
          <div className="flex items-center gap-gutter-xs shrink-0">
            {order.hasFileCopy && fileUrl && (
              <button
                type="button"
                onClick={handleDownload}
                className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  download
                </span>
                <span>Download Copy</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close order viewer"
              className="inline-flex items-center justify-center w-8 h-8 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface hover:bg-light-surface-container cursor-pointer"
            >
              <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                close
              </span>
            </button>
          </div>
        </header>

        {/* Tabs */}
        <div className="px-5 border-b border-light-outline-variant flex items-center gap-gutter-md bg-light-surface-container-lowest">
          <button
            type="button"
            onClick={() => setActiveTab('document')}
            className={`inline-flex items-center gap-gutter-xs px-1 py-2.5 border-b-2 font-label text-label-md cursor-pointer ${
              activeTab === 'document'
                ? 'border-light-primary text-light-primary'
                : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
            }`}
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              description
            </span>
            <span>
              Original Order Copy {order.hasFileCopy ? `(${formatBytes(order.sourceFileSize)})` : '(None)'}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('details')}
            className={`inline-flex items-center gap-gutter-xs px-1 py-2.5 border-b-2 font-label text-label-md cursor-pointer ${
              activeTab === 'details'
                ? 'border-light-primary text-light-primary'
                : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
            }`}
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              fact_check
            </span>
            <span>Saved Student Details ({order.entries.length})</span>
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 flex flex-col gap-gutter-md">
          {activeTab === 'document' ? (
            !order.hasFileCopy ? (
              <div className="p-8 text-center bg-light-surface-container-low rounded border border-light-outline-variant flex flex-col items-center gap-gutter-xs">
                <span className="material-symbols-outlined text-[32px] text-light-on-surface-variant" aria-hidden="true">
                  draft
                </span>
                <p className="font-title text-title-md text-light-on-surface">
                  No uploaded file attached to this manual entry
                </p>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  Switch to the &ldquo;Saved Student Details&rdquo; tab to view all recorded readmission details.
                </p>
              </div>
            ) : loadingFile ? (
              <div className="p-10 text-center font-body text-body-md text-light-on-surface-variant">
                Loading saved university order copy from database...
              </div>
            ) : fileError ? (
              <div className="p-4 rounded bg-light-error-container text-light-on-error-container font-body text-body-md">
                {fileError}
              </div>
            ) : fileUrl && isPdf ? (
              <div className="flex flex-col gap-gutter-xs">
                <div className="flex items-center justify-between text-light-on-surface-variant font-mono text-[12px]">
                  <span>{fileName}</span>
                  <span>{formatBytes(order.sourceFileSize)}</span>
                </div>
                <iframe
                  title={order.orderNo || fileName}
                  src={fileUrl}
                  className="w-full h-[64vh] rounded border border-light-outline-variant bg-light-surface-container-low"
                />
              </div>
            ) : fileUrl && isImage ? (
              <div className="flex flex-col items-center gap-gutter-sm">
                <img
                  src={fileUrl}
                  alt={order.orderNo || fileName}
                  className="max-w-full max-h-[64vh] object-contain rounded border border-light-outline-variant"
                />
              </div>
            ) : (
              <div className="p-8 text-center bg-light-surface-container-low rounded border border-light-outline-variant flex flex-col items-center gap-gutter-sm">
                <span className="material-symbols-outlined text-[36px] text-light-primary" aria-hidden="true">
                  table_view
                </span>
                <p className="font-title text-title-md text-light-on-surface">{fileName}</p>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  Spreadsheet copy stored in database ({formatBytes(order.sourceFileSize)}). Click Download Copy above to open in Excel.
                </p>
              </div>
            )
          ) : (
            <div className="flex flex-col gap-gutter-md">
              {order.sourceFileSha256 && (
                <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-wrap items-center justify-between gap-gutter-xs">
                  <div>
                    <span className="block font-label text-label-sm text-light-on-surface-variant uppercase">
                      Document Integrity Fingerprint (SHA-256)
                    </span>
                    <code className="font-mono text-[12px] text-light-on-surface break-all">
                      {order.sourceFileSha256}
                    </code>
                  </div>
                  {order.orderVerified && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-label-sm">
                      <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                        verified_user
                      </span>
                      <span>Authenticity Verified</span>
                    </span>
                  )}
                </div>
              )}

              {order.subject && (
                <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant">
                  <span className="block font-label text-label-sm text-light-on-surface-variant uppercase">
                    Proceedings Subject
                  </span>
                  <p className="font-body text-body-md text-light-on-surface mt-0.5">{order.subject}</p>
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-gutter-sm">
                <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant">
                  <span className="block font-label text-label-sm text-light-on-surface-variant">Updated Students</span>
                  <span className="font-title text-title-lg text-light-primary tabular-nums">{order.updatedCount}</span>
                </div>
                <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant">
                  <span className="block font-label text-label-sm text-light-on-surface-variant">Added (Transfer In)</span>
                  <span className="font-title text-title-lg text-light-on-surface tabular-nums">{order.addedCount}</span>
                </div>
                <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant">
                  <span className="block font-label text-label-sm text-light-on-surface-variant">Total Rows in Order</span>
                  <span className="font-title text-title-lg text-light-on-surface tabular-nums">{order.entries.length}</span>
                </div>
                <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant">
                  <span className="block font-label text-label-sm text-light-on-surface-variant">Applied Reg. Nos</span>
                  <span className="font-title text-title-lg text-success tabular-nums">{order.appliedRegNos.length}</span>
                </div>
              </div>

              <div className="overflow-x-auto border border-light-outline-variant rounded">
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                      <th className="px-3 py-2 font-label text-label-sm text-light-on-surface-variant uppercase">Reg. No</th>
                      <th className="px-3 py-2 font-label text-label-sm text-light-on-surface-variant uppercase">Student</th>
                      <th className="px-3 py-2 font-label text-label-sm text-light-on-surface-variant uppercase">Batch Shift</th>
                      <th className="px-3 py-2 font-label text-label-sm text-light-on-surface-variant uppercase">Target Sem / AY</th>
                      <th className="px-3 py-2 font-label text-label-sm text-light-on-surface-variant uppercase">Break Years</th>
                      <th className="px-3 py-2 font-label text-label-sm text-light-on-surface-variant uppercase">Status</th>
                      <th className="px-3 py-2 font-label text-label-sm text-light-on-surface-variant uppercase">Applied</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-light-outline-variant">
                    {displayEntries.map((entry, idx) => (
                      <tr key={`${entry.regNo}-${idx}`} className="hover:bg-light-surface-container-low">
                        <td className="px-3 py-2 font-mono text-mono-sm text-light-primary tabular-nums">
                          <button
                            type="button"
                            onClick={() => openStudentProfile(entry.regNo)}
                            className="hover:underline cursor-pointer text-left"
                          >
                            {entry.regNo || '—'}
                          </button>
                        </td>
                        <td className="px-3 py-2 font-body text-body-md text-light-on-surface">
                          <button
                            type="button"
                            onClick={() => openStudentProfile(entry.regNo)}
                            className="font-semibold hover:underline cursor-pointer text-left"
                          >
                            {entry.studentName || '—'}
                          </button>
                          <div className="font-body text-[12px] text-light-on-surface-variant">{entry.course}</div>
                        </td>
                        <td className="px-3 py-2 font-mono text-mono-sm text-light-on-surface whitespace-nowrap">
                          {entry.originalBatch && entry.originalBatch !== entry.continuingBatch
                            ? `${entry.originalBatch} → ${entry.continuingBatch}`
                            : entry.continuingBatch || '—'}
                        </td>
                        <td className="px-3 py-2 font-body text-body-md text-light-on-surface whitespace-nowrap">
                          {entry.targetSemester ? `Sem ${semesterToRoman(entry.targetSemester)}` : '—'}
                          {entry.targetAcademicYear ? ` · ${entry.targetAcademicYear}` : ''}
                        </td>
                        <td className="px-3 py-2 font-mono text-[12px] text-light-on-surface-variant">
                          {entry.breakOfStudyYears || '—'}
                        </td>
                        <td className="px-3 py-2 font-label text-label-sm text-light-on-surface">
                          {entry.targetStatus}
                        </td>
                        <td className="px-3 py-2">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded-xs font-label text-label-sm ${
                              entry.applied
                                ? 'bg-success-container text-on-success-container'
                                : 'bg-light-surface-container-high text-light-on-surface-variant'
                            }`}
                          >
                            {entry.applied ? 'Saved' : 'Not applied'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
